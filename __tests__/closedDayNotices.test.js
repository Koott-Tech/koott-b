/**
 * Story 5.12, part B: what the job closed-day-notices makes of the closed days that the calendar sync
 * wrote down. Made-up therapists, a stand-in for the database and for the mail server; the time is the
 * job's `now`. Days are recorded here as the sync records them (utils/closedDays.js).
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockEnv = { LIVE_JOBS: true, FRONTEND_URL: 'https://site.example.test', ASSESSMENT_PSYCHOLOGIST_ID: 'free', TASK_EMAILS: false };
jest.mock('../config/env', () => new Proxy(jest.requireActual('../config/env'), { get: (t, k) => (k in mockEnv ? mockEnv[k] : t[k]) }));
const mockSend = jest.fn();
jest.mock('../utils/emailService', () => ({ sendCustomEmail: (...a) => mockSend(...a) }));
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../utils/logger', () => mockLog);

const fake = require('./support/fakeSupabase.cjs');
const { sendClosedDayNotices } = require('../services/closedDayNotices');
const google = require('../utils/googleCalendarService');
const sync = require('../services/calendarSyncService');
const { addDaysYmd } = require('../utils/istDate');

const TEAM = '00000000-0000-4000-8000-0000000000aa';
const asha = (over) => ({ id: 'asha', user_id: 'login-asha', first_name: 'Asha', last_name: 'Test', email: 'asha@example.test', is_active: true, shown_on_site: true, ...over });
/** An instant in India. */
const ist = (date, time = '10:00') => new Date(`${date}T${time}:00+05:30`);
const run = (date, time) => sendClosedDayNotices({ now: ist(date, time) });

const seed = (therapists = [asha()], more = {}) => fake.reset({
  psychologists: therapists, teams: [{ id: TEAM, name: 'Operations' }], staff_profiles: [], calendar_closed_days: [], calendar_closed_notices: [],
  notifications: [], tasks: [], sessions: [], assessment_sessions: [], availability: [], ...more,
});
const days = (first, last) => { const out = []; for (let d = first; d <= last; d = addDaysYmd(d, 1)) out.push(d); return out; };
/** The sync closed `dates` for an event; its other rows get its new first and last day. */
const closes = (code, dates, { by = 'asha', at, first = dates[0], last = dates[dates.length - 1], ...over }) => {
  if (!over.repeats) fake.table('calendar_closed_days').filter((r) => r.event_code === code && r.psychologist_id === by).forEach((r) => Object.assign(r, { first_day: first, last_day: last, ends_on: last }));
  dates.forEach((date) => fake.table('calendar_closed_days').push({
    psychologist_id: by, closed_date: date, event_code: code, several: false, repeats: false, quiet: false, first_day: over.repeats ? date : first, last_day: over.repeats ? date : last, ends_on: over.repeats ? date : last, closed_at: at.toISOString(), ...over,
  }));
};
const session = (id, date, time, over) => fake.table('sessions').push({ id, psychologist_id: 'asha', client_id: 'client-secretname', status: 'booked', scheduled_date: date, scheduled_time: `${time}:00`, ...over });

const mails = () => mockSend.mock.calls.map(([m]) => m.subject);
const notices = () => fake.rows('notifications').map((n) => n.title);
const tasks = () => fake.rows('tasks').map((t) => t.details);
const told = (...titles) => { expect(notices()).toEqual(titles); expect(mails()).toEqual(titles); };
const SOON = 'Koott closed 11 to 15 January for bookings';
const EVENING = 'You are closed on Koott tomorrow, Monday 11 January';
const leave = (over) => closes('leave', days('2027-01-11', '2027-01-15'), { at: ist('2027-01-04', '09:00'), ...over });
const notSent = () => Object.assign(new Error('550 refused'), { notSent: true });

beforeEach(() => {
  jest.clearAllMocks();
  mockSend.mockReset().mockResolvedValue({ accepted: ['asha@example.test'], rejected: [] });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  seed();
});
afterEach(() => jest.restoreAllMocks());

describe('soon after the event (criteria 1 and 2)', () => {
  it('one notice for the login and one email with the link, and nothing more on later runs', async () => {
    leave();
    expect(await run('2027-01-04', '09:05')).toMatchObject({ success: true, sent: 1 });
    await run('2027-01-04', '09:10');
    await run('2027-01-05');
    told(SOON);
    const [notice] = fake.rows('notifications');
    const [[mail]] = mockSend.mock.calls;
    expect(notice).toMatchObject({ user_id: 'login-asha', is_read: false });
    expect(notice.message).toContain('from Monday, 11 January to Friday, 15 January 2027.');
    expect(notice.message).not.toContain('http');
    expect(mail).toMatchObject({ to: 'asha@example.test', text: `${notice.message}\n\nhttps://site.example.test/psychologist/availability` });
    expect(mail.html).toContain('href="https://site.example.test/psychologist/availability"');
    expect(fake.rows('calendar_closed_notices')).toEqual([expect.objectContaining({ kind: 'soon', about_day: '2027-01-15', skipped: false, notice_at: expect.any(String), sent_at: expect.any(String) })]);
    expect(tasks()).toEqual([]);
  });

  it('told once and then made to repeat: no message for each of the later days', async () => {
    closes('friday', ['2027-01-15'], { at: ist('2027-01-04', '09:00') });
    await run('2027-01-04', '09:05');
    closes('friday', ['2027-01-22', '2027-01-29'], { at: ist('2027-01-05', '09:00'), repeats: true });
    for (const date of ['2027-01-05', '2027-01-14', '2027-01-21', '2027-01-28']) { await run(date, '09:05'); await run(date, '18:05'); }
    told('Koott closed 15 January for bookings');
  });

  it('moved to other days before the job ran: the session on the old day, still closed, is not forgotten', async () => {
    session('left', '2027-01-06', '10:00');
    closes('leave', ['2027-01-06'], { at: ist('2027-01-04', '09:00') });
    leave({ at: ist('2027-01-04', '09:02') });
    await run('2027-01-04', '09:05');
    await run('2027-01-04', '09:10');
    told(SOON);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toContain('Monday, 11 January to Friday, 15 January 2027; Wednesday, 6 January 2027');
    expect(tasks()[0]).toContain('- Wednesday, 6 January 2027 at 10:00 AM');
  });

  it('the same after it was told once: a day it closed and left again between two runs', async () => {
    leave();
    await run('2027-01-04', '09:05');
    session('left', '2027-01-20', '10:00');
    closes('leave', ['2027-01-20'], { at: ist('2027-01-04', '09:07') });
    fake.table('calendar_closed_days').forEach((r) => Object.assign(r, { first_day: '2027-01-11', last_day: '2027-01-15', ends_on: '2027-01-15' }));
    await run('2027-01-04', '09:10');
    await run('2027-01-04', '09:15');
    told(SOON, 'Koott closed 20 January for bookings');
    expect(tasks()).toHaveLength(1);
  });

  it('a day the event left, opened again and booked by a client: it is not closed, so nothing is said', async () => {
    leave();
    await run('2027-01-04', '09:05');
    fake.table('calendar_closed_days').forEach((r) => Object.assign(r, { last_day: '2027-01-14', ends_on: '2027-01-14', ...(r.closed_date === '2027-01-15' && { closed_at: ist('2027-01-04', '09:07').toISOString() }) }));
    fake.table('availability').push({ psychologist_id: 'asha', date: '2027-01-15', time_slots: ['10:00', '11:00'], is_available: true });
    session('new', '2027-01-15', '10:00');
    await run('2027-01-04', '09:10');
    told(SOON);
    expect(tasks()).toEqual([]);
  });

  it('closed at the first reading, opened again and then booked by a client: no task for Operations', async () => {
    leave({ quiet: true });
    await run('2027-01-04', '09:05');
    fake.table('availability').push({ psychologist_id: 'asha', date: '2027-01-15', time_slots: ['10:00', '11:00'], is_available: true });
    session('new', '2027-01-15', '10:00');
    await run('2027-01-04', '09:10');
    expect(tasks()).toEqual([]);
    session('there', '2027-01-14', '10:00'); // the control: a day that is still closed
    await run('2027-01-04', '09:15');
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).not.toContain('15 January');
  });

  it('a further day of a long event says nothing; longer is told once with the new days; shorter is not', async () => {
    closes('leave', days('2027-01-11', '2027-01-13'), { at: ist('2027-01-04', '09:00'), last: '2027-01-15' });
    await run('2027-01-04', '09:05');
    closes('leave', ['2027-01-14'], { at: ist('2027-01-05', '00:10'), first: '2027-01-11', last: '2027-01-15' });
    await run('2027-01-05', '00:15');
    told(SOON);
    closes('leave', ['2027-01-18'], { at: ist('2027-01-06', '09:00'), first: '2027-01-11', last: '2027-01-18' });
    await run('2027-01-06', '09:05');
    await run('2027-01-06', '09:10');
    told(SOON, 'Koott closed 11 to 18 January for bookings');
    fake.table('calendar_closed_days').forEach((r) => { r.last_day = '2027-01-13'; });
    await run('2027-01-07');
    expect(mails()).toHaveLength(2);
  });

  it('longer, but nothing more was closed: not told', async () => {
    leave();
    await run('2027-01-04', '09:05');
    fake.table('calendar_closed_days').forEach((r) => { r.last_day = '2027-01-17'; }); // a weekend she does not work
    await run('2027-01-04', '09:20');
    told(SOON);
  });

  it('an event moved to other days names the new ones, not those between', async () => {
    leave();
    await run('2027-01-04', '09:05');
    closes('leave', days('2027-01-20', '2027-01-22'), { at: ist('2027-01-04', '10:00') });
    await run('2027-01-04', '10:05');
    told(SOON, 'Koott closed 20 to 22 January for bookings');
  });

  it('an event that began before today is told from today, to its real last day', async () => {
    closes('leave', days('2027-01-11', '2027-01-29'), { at: ist('2027-01-12', '09:00'), last: '2028-12-31' });
    await run('2027-01-12', '09:05');
    told('Koott closed 12 January 2027 to 31 December 2028 for bookings');
  });

  it('several events that close a day together, and another day: each is told', async () => {
    closes('both', ['2027-01-11'], { at: ist('2027-01-04', '09:00'), several: true });
    fake.table('calendar_closed_days').push({ ...fake.rows('calendar_closed_days')[0], closed_date: '2027-01-20', first_day: '2027-01-20', last_day: '2027-01-20' });
    await run('2027-01-04', '09:05');
    await run('2027-01-04', '09:10');
    told('Koott closed 11 January for bookings', 'Koott closed 20 January for bookings');
    expect(mockSend.mock.calls[0][0].text).toContain('delete the event or events');
  });
});

describe('the evening before (criterion 3)', () => {
  beforeEach(async () => {
    leave();
    await run('2027-01-04', '09:05');
    fake.table('notifications').length = 0;
    mockSend.mockClear();
  });
  const evenings = async (date) => { for (const time of ['17:55', '18:00', '18:05', '20:55']) await run(date, time); };

  it('at 18:00, once, and only before the first of several days', async () => {
    await run('2027-01-10', '17:59');
    told();
    for (const date of days('2027-01-09', '2027-01-15')) await evenings(date);
    told(EVENING);
    expect(mockSend.mock.calls[0][0].text).toContain('You are closed until Friday, 15 January.');
  });

  it('the job did not run at 18:00: until 21:00, then not at all', async () => {
    await run('2027-01-10', '21:00');
    await run('2027-01-10', '23:30');
    told();
    await run('2027-01-10', '20:59');
    told(EVENING);
  });

  it.each([
    ['opened again', [{ time_slots: ['9:00 AM'] }], 0],
    ['still closed, also when the event was deleted', [{ time_slots: [] }], 1],
    ['the only hour is booked', [{ time_slots: ['16:00'] }], 1],
    ['the only hour is blocked', [{ time_slots: ['10:00'] }], 1],
  ])('%s', async (_, rows, count) => {
    fake.table('availability').push(...rows.map((r) => ({ id: 'd', psychologist_id: 'asha', date: '2027-01-11', is_available: true, ...r })));
    fake.table('psychologist_date_blocks').push({ id: 'b', psychologist_id: 'asha', date: '2027-01-11', time_slots: ['10:00'] });
    session('s1', '2027-01-11', '16:00');
    await run('2027-01-10', '18:00');
    expect(mails()).toHaveLength(count);
    expect(notices()).toHaveLength(count);
  });

  it('entered at 17:00 or 22:00 for tomorrow: the first message only', async () => {
    seed();
    closes('late', ['2027-01-11'], { at: ist('2027-01-10', '17:00') });
    await run('2027-01-10', '17:03');
    await evenings('2027-01-10');
    told('Koott closed 11 January for bookings');
    seed();
    mockSend.mockClear();
    closes('late', ['2027-01-11'], { at: ist('2027-01-10', '22:00') });
    await run('2027-01-10', '22:03');
    await run('2027-01-10', '23:55');
    told('Koott closed 11 January for bookings');
  });

  it('entered at 18:01, found by the evening\'s own run: the first message only', async () => {
    seed();
    closes('late', ['2027-01-11'], { at: ist('2027-01-10', '18:01') });
    await run('2027-01-10', '18:03');
    told('Koott closed 11 January for bookings');
  });
});

it('a day closed in Koott has no row, so only the day that the calendar closed is told (criterion 4)', async () => {
  closes('trip', ['2027-01-20'], { at: ist('2027-01-10', '17:50') });
  fake.table('availability').push({ id: 'd', psychologist_id: 'asha', date: '2027-01-11', time_slots: [], is_available: false });
  session('s1', '2027-01-11', '10:00');
  await run('2027-01-10', '18:00');
  told('Koott closed 20 January for bookings');
  expect(tasks()).toEqual([]);
});

describe('an event that repeats (criterion 5)', () => {
  it('ten weeks: one message in all, one more for a Friday with a session, and a new event as usual', async () => {
    const fridays = Array.from({ length: 13 }, (_, i) => addDaysYmd('2027-01-08', 7 * i));
    for (let day = '2027-01-04'; day <= '2027-03-14'; day = addDaysYmd(day, 1)) {
      const open = fridays.filter((f) => f <= addDaysYmd(day, 20) && !fake.rows('calendar_closed_days').some((r) => r.closed_date === f && r.event_code === 'fridays'));
      if (open.includes('2027-02-26')) session('s1', '2027-02-26', '10:00');
      if (open.length) closes('fridays', open, { at: ist(day, '00:10'), repeats: true });
      if (day === '2027-02-01') closes('trip', ['2027-02-10'], { at: ist(day, '00:10') });
      await run(day, '00:15');
      await run(day, '18:00');
    }
    told(
      'Koott closed 8 January for bookings',
      'Koott closed 10 February for bookings',
      'Koott closed 26 February for bookings',
      'You are closed on Koott tomorrow, Wednesday 10 February',
    );
    expect(mockSend.mock.calls[0][0].text).toContain('This event repeats.');
    expect(mockSend.mock.calls[2][0].text).toContain('This session is still booked: Friday, 26 February at 10:00 AM.');
    expect(tasks()).toHaveLength(1);
  });
});

it('nothing beyond the columns of the closed day can appear (criterion 6)', async () => {
  leave({ summary: 'Scan at City Hospital', description: 'Scan', location: 'City Hospital', attendees: ['guest@example.test'] });
  session('s1', '2027-01-12', '16:00', { notes: 'Scan' });
  mockSend.mockRejectedValueOnce(notSent());
  await run('2027-01-04', '09:05');
  await run('2027-01-04', '09:10');
  const { calendar_closed_notices: rows, notifications, tasks: made } = Object.fromEntries(['calendar_closed_notices', 'notifications', 'tasks'].map((t) => [t, fake.rows(t)]));
  const everything = JSON.stringify([rows, notifications, made, mockSend.mock.calls, mockLog.info.mock.calls, mockLog.warn.mock.calls, mockLog.error.mock.calls]);
  expect(everything).toContain('11 January');
  expect(everything).not.toMatch(/Scan|City|Hospital|guest@|secretname/);
});

describe('nothing is sent twice (criterion 7)', () => {
  const change = (patch) => Object.assign(fake.table('calendar_closed_notices')[0], patch);

  it('two programs at the same moment', async () => {
    leave();
    session('s1', '2027-01-12', '16:00');
    await Promise.all([run('2027-01-04', '09:05'), run('2027-01-04', '09:05')]);
    told(SOON);
    expect(tasks()).toHaveLength(1);
    await Promise.all([run('2027-01-10', '18:00'), run('2027-01-10', '18:00')]);
    told(SOON, EVENING);
  });

  it('two programs that take over the same row', async () => {
    leave();
    mockSend.mockRejectedValueOnce(notSent());
    await run('2027-01-04', '09:05');
    await Promise.all([run('2027-01-04', '09:10'), run('2027-01-04', '09:10')]);
    expect(mails()).toEqual([SOON, SOON]); // the refused one and one that was sent
    expect(notices()).toEqual([SOON]);
  });

  // Each stop leaves the row as it is written up to there, still claimed by the program that is gone.
  it.each([
    ['before anything', { notice_at: null, task_at: null, sending_at: null, sent_at: null }, 1],
    ['after the notice', { task_at: null, sending_at: null, sent_at: null }, 1],
    ['after the task', { sending_at: null, sent_at: null }, 1],
    ['after the email was handed over', { sent_at: null }, 0],
  ])('stopped %s: the next one goes on after 10 minutes', async (when, left, sentAgain) => {
    leave();
    session('s1', '2027-01-12', '16:00');
    await run('2027-01-04', '09:05');
    change({ ...left, claimed_at: ist('2027-01-04', '09:05').toISOString(), claimed_by: 'gone' });
    if (when === 'before anything') { fake.table('notifications').length = 0; fake.table('tasks').length = 0; }
    if (when === 'after the notice') fake.table('tasks').length = 0;
    mockSend.mockClear();
    await run('2027-01-04', '09:10');
    expect(mails()).toEqual([]);
    await run('2027-01-04', '09:20');
    await run('2027-01-04', '09:25');
    expect(mails()).toHaveLength(sentAgain);
    expect(notices()).toEqual([SOON]);
    expect(tasks()).toHaveLength(1);
    expect(fake.rows('calendar_closed_notices')).toHaveLength(1);
  });

  it('stopped between making the notice and the task and writing that down: neither is made again', async () => {
    leave();
    session('s1', '2027-01-12', '16:00');
    await run('2027-01-04', '09:05');
    change({ notice_at: null, task_at: null, claimed_at: null });
    await run('2027-01-04', '09:10');
    told(SOON);
    expect(tasks()).toHaveLength(1);
    expect(fake.rows('calendar_closed_notices')[0]).toMatchObject({ notice_at: expect.any(String), task_at: expect.any(String) });
  });

  it('an email that did not leave is tried again until the day begins, at most once an hour in the end', async () => {
    leave();
    mockSend.mockRejectedValue(notSent());
    expect(await run('2027-01-04', '09:05')).toMatchObject({ success: true, unsent: 1 });
    expect(notices()).toEqual([SOON]);
    for (let m = 5; m <= 24 * 60; m += 5) await sendClosedDayNotices({ now: new Date(ist('2027-01-04', '09:05').getTime() + m * 60000) });
    expect(mockSend.mock.calls.length).toBeGreaterThan(20);
    expect(mockSend.mock.calls.length).toBeLessThan(35);
    mockSend.mockClear();
    await run('2027-01-11', '00:01');
    expect(mails()).toEqual([]);
    mockSend.mockResolvedValue({});
    await run('2027-01-10', '23:00');
    await run('2027-01-10', '23:30');
    expect(mails()).toEqual([SOON]);
  });

  it('one that may have arrived is not', async () => {
    leave();
    mockSend.mockRejectedValueOnce(Object.assign(new Error('connection lost'), { notSent: false }));
    await run('2027-01-04', '09:05');
    await run('2027-01-04', '09:30');
    await run('2027-01-05');
    told(SOON);
  });

  it('the evening message that did not leave is not tried again once she opened the day', async () => {
    leave();
    await run('2027-01-04', '09:05');
    mockSend.mockReset().mockRejectedValueOnce(notSent()).mockResolvedValue({});
    await run('2027-01-10', '18:00');
    fake.table('availability').push({ id: 'd', psychologist_id: 'asha', date: '2027-01-11', time_slots: ['09:00'], is_available: true });
    await run('2027-01-10', '18:05');
    expect(mails()).toEqual([EVENING]);
  });

  it('a failure of one therapist, of a notice or of a task holds back nothing else', async () => {
    seed([asha(), asha({ id: 'bina', user_id: 'login-bina', first_name: 'Bina', email: 'bina@example.test' })]);
    leave();
    leave({ by: 'bina' });
    session('s1', '2027-01-12', '16:00');
    fake.failNext('notifications', 'insert', { message: 'boom' });
    fake.failNext('tasks', 'upsert', { message: 'boom' });
    expect(await run('2027-01-04', '09:05')).toMatchObject({ success: false, sent: 2, failures: 2 });
    expect(notices()).toHaveLength(1);
    expect(await run('2027-01-04', '09:10')).toMatchObject({ success: true, sent: 0 });
    expect(notices()).toHaveLength(2);
    expect(tasks()).toHaveLength(1);
    fake.failNext('calendar_closed_days', 'select', { message: 'boom' });
    fake.table('calendar_closed_notices').length = 0;
    mockSend.mockClear();
    expect(await run('2027-01-04', '09:15')).toMatchObject({ success: false });
    expect(mockSend.mock.calls.length).toBeGreaterThan(0);
  });
});

describe('no flood at the start (criterion 8)', () => {
  const twelve = () => Array.from({ length: 12 }, (_, i) => closes(`old-${i}`, [addDaysYmd('2027-01-06', i)], { at: ist('2027-01-04', '09:00'), quiet: true }));

  it('12 events that were there: none is told soon, each has its evening, a new event is told as usual', async () => {
    twelve();
    await run('2027-01-05', '10:00');
    told();
    await run('2027-01-05', '18:00');
    told('You are closed on Koott tomorrow, Wednesday 6 January');
    closes('new', ['2027-01-20'], { at: ist('2027-01-05', '19:00') });
    await run('2027-01-05', '19:05');
    expect(mails()[1]).toBe('Koott closed 20 January for bookings');
    expect(mails()).toHaveLength(2);
  });

  it('a further day of an event that was there is not told, one that repeats neither; one made longer is', async () => {
    closes('long', ['2027-01-20'], { at: ist('2027-01-04', '09:00'), quiet: true, last: '2027-02-28' });
    closes('fridays', ['2027-01-08'], { at: ist('2027-01-04', '09:00'), quiet: true, repeats: true });
    leave({ quiet: true });
    // Before the job ran for the first time.
    closes('long', ['2027-01-21'], { at: ist('2027-01-05', '00:10'), first: '2027-01-20', last: '2027-02-28' });
    closes('fridays', ['2027-01-15'], { at: ist('2027-01-05', '00:10'), repeats: true });
    await run('2027-01-05', '00:15');
    closes('long', ['2027-01-22'], { at: ist('2027-01-06', '00:10'), first: '2027-01-20', last: '2027-02-28' });
    closes('fridays', ['2027-01-22'], { at: ist('2027-01-06', '00:10'), repeats: true });
    await run('2027-01-06', '00:15');
    told();
    closes('leave', ['2027-01-18'], { at: ist('2027-01-06', '09:00'), first: '2027-01-11', last: '2027-01-18' });
    await run('2027-01-06', '09:05');
    expect(mails()).toHaveLength(1);
  });

  it('one task for all their sessions, without a message (criterion 10)', async () => {
    twelve();
    session('s1', '2027-01-06', '16:00');
    session('s2', '2027-01-08', '11:00');
    fake.table('assessment_sessions').push({ id: 'a1', psychologist_id: 'asha', status: 'reserved', scheduled_date: '2027-01-09', scheduled_time: '12:00:00' });
    await Promise.all([run('2027-01-05'), run('2027-01-05')]);
    await run('2027-01-05', '10:05');
    told();
    expect(fake.rows('tasks')).toEqual([expect.objectContaining({ auto_key: `closed-days:${fake.rows('calendar_closed_notices').find((n) => n.kind === 'start').id}`, assignee_type: 'team', assignee_id: TEAM })]);
    ['Wednesday, 6 January 2027 at 4:00 PM', 'Friday, 8 January 2027 at 11:00 AM', 'Saturday, 9 January 2027 at 12:00 PM'].forEach((s) => expect(tasks()[0]).toContain(`- ${s}`));
  });

  it('a further day with a session, closed before the job ran for the first time, is told', async () => {
    closes('long', ['2027-01-20'], { at: ist('2027-01-04', '09:00'), quiet: true, last: '2027-02-28' });
    closes('long', ['2027-01-21'], { at: ist('2027-01-05', '00:10'), first: '2027-01-20', last: '2027-02-28' });
    session('s1', '2027-01-21', '16:00');
    await run('2027-01-05', '00:15');
    await run('2027-01-05', '00:20');
    expect(mails()).toHaveLength(1);
    expect(tasks()).toHaveLength(1);
  });
});

describe('who is told (criterion 9)', () => {
  it.each([
    ['inactive', asha({ is_active: false }), {}],
    ['not shown on the site', asha({ shown_on_site: false }), {}],
    ['left', asha(), { staff_profiles: [{ id: 'p', person_type: 'psychologist', person_id: 'asha', offboarded_at: '2027-01-01T00:00:00Z' }] }],
  ])('%s: no message, also not later, but the task', async (_, therapist, more) => {
    seed([therapist], more);
    leave();
    session('s1', '2027-01-12', '16:00');
    await run('2027-01-04', '09:05');
    expect(tasks()).toHaveLength(1);
    Object.assign(fake.table('psychologists')[0], { is_active: true, shown_on_site: true });
    fake.table('staff_profiles').length = 0;
    await run('2027-01-05');
    await run('2027-01-10', '18:00');
    told();
    expect(tasks()).toHaveLength(1);
    expect(fake.rows('calendar_closed_notices').every((n) => n.skipped)).toBe(true);
    closes('new', ['2027-01-20'], { at: ist('2027-01-10', '19:00') });
    await run('2027-01-10', '19:05');
    told('Koott closed 20 January for bookings');
  });

  it('the account for free assessments', async () => {
    seed([asha(), asha({ id: 'free', email: 'free@example.test' })]);
    leave();
    leave({ by: 'free' });
    await run('2027-01-04', '09:05');
    await run('2027-01-10', '18:00');
    told(SOON, EVENING);
    expect(mockSend.mock.calls.map(([m]) => m.to)).toEqual(['asha@example.test', 'asha@example.test']);
  });

  it('without a login the email only, without an email address the notice only', async () => {
    seed([asha({ user_id: null })]);
    leave();
    await run('2027-01-04', '09:05');
    expect([mails(), notices()]).toEqual([[SOON], []]);
    mockSend.mockClear();
    seed([asha({ email: null })]);
    leave();
    await run('2027-01-04', '09:05');
    expect([mails(), notices()]).toEqual([[], [SOON]]);
  });
});

describe('sessions on a closed day (criterion 10)', () => {
  const TWO = 'These sessions are still booked: Tuesday, 12 January at 4:00 PM and Thursday, 14 January at 11:00 AM.';
  beforeEach(async () => {
    session('s1', '2027-01-12', '16:00');
    session('s2', '2027-01-14', '11:00');
    session('gone', '2027-01-13', '11:00', { status: 'cancelled' });
    session('open', '2027-01-08', '11:00');
    leave();
    await run('2027-01-04', '09:05');
  });

  it('the message names them, Operations gets one task, the sessions stay as they are', async () => {
    const before = fake.rows('sessions');
    await run('2027-01-04', '09:10');
    told(SOON);
    expect(mockSend.mock.calls[0][0].text).toContain(TWO);
    expect(fake.rows('tasks')).toEqual([expect.objectContaining({
      title: '2 sessions are booked on closed days: Asha Test', assignee_type: 'team', assignee_id: TEAM, link_type: 'therapist', link_id: 'asha',
      auto_key: `closed-days:${fake.rows('calendar_closed_notices')[0].id}`,
    })]);
    ['Asha Test', 'Monday, 11 January to Friday, 15 January 2027', '- Tuesday, 12 January 2027 at 4:00 PM\n- Thursday, 14 January 2027 at 11:00 AM', 'Ask the therapist whether these sessions should be moved']
      .forEach((words) => expect(tasks()[0]).toContain(words));
    expect(JSON.stringify([fake.rows('tasks'), mockSend.mock.calls])).not.toContain('secretname');
    expect(fake.rows('sessions')).toEqual(before);
  });

  it('a further day with a session, also the last day told: one more message and task, naming only that one', async () => {
    seed();
    closes('leave', days('2027-01-11', '2027-01-14'), { at: ist('2027-01-04', '09:00'), last: '2027-01-15' });
    session('s1', '2027-01-12', '16:00');
    await run('2027-01-04', '09:05');
    mockSend.mockClear();
    session('s3', '2027-01-15', '10:00');
    closes('leave', ['2027-01-15'], { at: ist('2027-01-05', '00:10'), first: '2027-01-11' });
    await Promise.all([run('2027-01-05', '00:15'), run('2027-01-05', '00:15')]);
    await run('2027-01-05', '00:20');
    expect(mails()).toEqual([SOON]);
    expect(mockSend.mock.calls[0][0].text).toContain('This session is still booked: Friday, 15 January at 10:00 AM.');
    expect(tasks()).toHaveLength(2);
    expect(tasks()[1]).not.toContain('12 January');
  });
});

it('gone 90 days after their day, also without a calendar; the message of an event that still closes days stays', async () => {
  seed([asha(), asha({ id: 'bina', email: null, user_id: null, google_calendar_credentials: null })]);
  const [now, old] = ['2027-04-20', addDaysYmd('2027-04-20', -91)];
  const row = (closed_date, event_code, by = 'asha') => ({ psychologist_id: by, closed_date, event_code, several: false, repeats: true, first_day: closed_date, last_day: closed_date, ends_on: closed_date, quiet: false, closed_at: ist(old).toISOString() });
  const notice = (event_code, about_day, by = 'asha') => ({ id: `${event_code} ${about_day}`, psychologist_id: by, event_code, kind: 'soon', about_day, first_day: about_day, last_day: about_day, session_ids: [], skipped: true, created_at: ist(old).toISOString() });
  fake.table('calendar_closed_days').push(row(old, 'gone'), row(old, 'fridays'), row(addDaysYmd(old, 1), 'edge'), row('2027-04-30', 'fridays'), row(old, 'x', 'bina'));
  fake.table('calendar_closed_notices').push(notice('gone', old), notice('fridays', old), notice('new', '2027-04-25'), notice('x', old, 'bina'));
  expect(await run(now)).toMatchObject({ success: true });
  expect(fake.rows('calendar_closed_days').map((r) => r.event_code).sort()).toEqual(['edge', 'fridays']);
  expect(fake.rows('calendar_closed_notices').map((n) => n.event_code).sort()).toEqual(['fridays', 'new']);
  told();
});

/** The real sync and the job after it, with the clock at that moment; only Google's own client is replaced. */
describe('from the calendar to the message', () => {
  const HOURS = ['09:00', '10:00', '16:00'];
  const NEW = { access_token: 'made-up', refresh_token: 'made-up' };
  const event = (id, a, b = a, more = {}) => ({ id, status: 'confirmed', summary: 'Scan', start: { date: a }, end: { date: addDaysYmd(b, 1) }, ...more });
  const timed = (id, a, from, b, to) => event(id, a, b, { start: { dateTime: `${a}T${from}:00+05:30` }, end: { dateTime: `${b}T${to}:00+05:30` } });
  const day = (date) => ({ id: `day-${date}`, psychologist_id: 'asha', date, time_slots: HOURS, is_available: true, updated_at: '2026-12-01T00:00:00Z' });
  const open = (...dates) => dates.forEach((d) => { fake.table('availability').find((r) => r.date === d).time_slots = HOURS; });
  const stored = (date) => fake.rows('availability').find((r) => r.date === date).time_slots;
  const soon = (first, last) => `Koott closed ${first}${last ? ` to ${last}` : ''} January for bookings`;
  const eves = () => mails().filter((m) => m.startsWith('You are closed')).map((m) => m.split(', ')[1]);
  const text = (i) => mockSend.mock.calls[i][0].text;
  let events; let token;
  const start = (credentials) => seed([asha({ google_calendar_credentials: credentials })], { availability: days('2027-01-04', '2027-01-25').map(day) });
  const at = async (date, time, now = events) => {
    events = now;
    jest.setSystemTime(ist(date, time));
    await sync.syncPsychologistCalendar(fake.rows('psychologists')[0]).catch(() => {});
    await run(date, time);
  };
  const eveningsUntil = async (last) => { for (const d of days('2027-01-05', last)) await at(d, '18:03'); };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] });
    ['log', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {}));
    mockEnv.LIVE_JOBS = true;
    events = []; token = { nextSyncToken: 'n' };
    google.calendar = { events: { list: async () => ({ data: { items: events, ...token } }) } };
    start({ ...NEW, closedDaysSince: '2026-12-31T00:00:00.000Z' });
  });
  afterEach(() => { jest.useRealTimers(); mockEnv.LIVE_JOBS = true; });

  it.each([['Google gives no token', []], ['an event without times stays there', [{ id: 'untimed', status: 'confirmed', summary: 'Scan' }]]])('%s: quiet once, and a new event is told', async (_, there) => {
    token = {};
    start(NEW);
    await at('2027-01-04', '09:00', [...there, event('old', '2027-01-08')]);
    told();
    await at('2027-01-05', '09:00', [...there, event('old', '2027-01-08'), event('new', '2027-01-11', '2027-01-15')]);
    await at('2027-01-05', '09:20');
    told(SOON);
  });

  it('12 events, read before the opening and after it: nothing soon', async () => {
    token = {};
    start(NEW);
    mockEnv.LIVE_JOBS = false;
    const twelve = Array.from({ length: 12 }, (_, i) => event(`e${i}`, addDaysYmd('2027-01-08', i)));
    await at('2027-01-04', '09:00', twelve.slice(0, 6));
    mockEnv.LIVE_JOBS = true;
    await at('2027-01-04', '10:00', twelve);
    await at('2027-01-05', '10:00');
    told();
    await at('2027-01-05', '11:00', [...twelve, event('new', '2027-01-22')]);
    told(soon(22));
  });

  it('connected anew: sessions on days closed then are one more task, once, also in two processes', async () => {
    start(NEW);
    session('s1', '2027-01-08', '10:00');
    await at('2027-01-04', '09:00', [event('a', '2027-01-08')]);
    expect(tasks()).toHaveLength(1);
    for (const [now, id, date] of [['09:00', 's2', '2027-01-13'], ['11:00', 's3', '2027-01-14']]) { // two on one day
      fake.table('psychologists')[0].google_calendar_credentials = { ...NEW };
      session(id, date, '10:00');
      events = [event(id, date)];
      jest.setSystemTime(ist('2027-01-06', now));
      await sync.syncPsychologistCalendar(fake.rows('psychologists')[0]);
      await Promise.all([run('2027-01-06', now), run('2027-01-06', now)]);
      await at('2027-01-06', now.replace('00', '20'));
    }
    session('byhand', '2027-01-13', '16:00'); // staff book on a day that is closed already: not this story
    await at('2027-01-07', '09:00');
    told();
    expect(tasks().map((t) => t.match(/- .*/g))).toEqual([['- Friday, 8 January 2027 at 10:00 AM'], ['- Wednesday, 13 January 2027 at 10:00 AM'], ['- Thursday, 14 January 2027 at 10:00 AM']]);
    const starts = fake.rows('calendar_closed_notices').filter((n) => n.kind === 'start');
    expect(fake.rows('tasks').map((t) => t.auto_key)).toEqual(starts.map((n) => `closed-days:${n.id}`));
    expect(fake.rows('tasks')[1].title).toBe('A session is booked on a closed day: Asha Test');
  });

  it.each([['with a session booked in between', true], ['without', false]])('a day opened and closed again by the same event, %s', async (_, booked) => {
    await at('2027-01-04', '09:00', [event('leave', '2027-01-11', '2027-01-15')]);
    await at('2027-01-05', '09:00', [event('leave', '2027-01-11', '2027-01-13')]);
    open('2027-01-14', '2027-01-15');
    if (booked) session('s1', '2027-01-15', '10:00');
    await at('2027-01-06', '09:00', [event('leave', '2027-01-11', '2027-01-15')]);
    await at('2027-01-06', '09:20');
    expect(stored('2027-01-15')).toEqual([]);
    told(...(booked ? [SOON, SOON] : [SOON]));
    expect(tasks()).toHaveLength(booked ? 1 : 0);
    if (booked) expect(text(1)).toContain('This session is still booked: Friday, 15 January at 10:00 AM.');
  });

  it.each([
    ['moved earlier', ['2027-01-06', '2027-01-08'], [soon(6, 8)], ['Monday 11 January']], // the 6th was told less than 24 hours before
    ['longer at the front', ['2027-01-08', '2027-01-15'], [soon(8, 15)], ['Friday 8 January']],
    ['longer at the end', ['2027-01-11', '2027-01-18'], [soon(11, 18)], ['Monday 11 January']],
    ['shorter at the front', ['2027-01-13', '2027-01-15'], [], ['Monday 11 January']],
    ['shorter at the end', ['2027-01-11', '2027-01-12'], [], ['Monday 11 January']],
    ['moved later', ['2027-01-20', '2027-01-22'], [soon(20, 22)], ['Monday 11 January', 'Wednesday 20 January']],
    ['moved later by two days', ['2027-01-13', '2027-01-17'], [soon(13, 17)], ['Monday 11 January']],
  ])('an event that is %s', async (_, [a, b], again, evenings) => {
    await at('2027-01-04', '09:00', [event('leave', '2027-01-11', '2027-01-15')]);
    await at('2027-01-05', '18:01', [event('leave', a, b)]);
    await at('2027-01-05', '18:20');
    told(SOON, ...again);
    await eveningsUntil('2027-01-22');
    expect(mails()).toHaveLength(1 + again.length + evenings.length);
    expect(eves()).toEqual(evenings);
  });

  it('moved later: the evening message about the old days names them, not the new ones', async () => {
    await at('2027-01-04', '09:00', [event('leave', '2027-01-11', '2027-01-15')]);
    await at('2027-01-10', '12:00', [event('leave', '2027-01-20', '2027-01-22')]); // told less than 24 hours before, but of other days
    await at('2027-01-10', '18:03');
    expect(eves()).toEqual(['Monday 11 January']);
    expect(text(2)).toContain('You are closed until Friday, 15 January.');
  });

  it('moved before the job saw it, and moved about: no evening message for each day', async () => {
    jest.setSystemTime(ist('2027-01-04', '09:00'));
    for (const [a, b] of [['2027-01-11', '2027-01-15'], ['2027-01-20', '2027-01-22']]) {
      events = [event('leave', a, b)];
      await sync.syncPsychologistCalendar(fake.rows('psychologists')[0]);
    }
    for (const [i, a] of ['2027-01-20', '2027-01-06', '2027-01-20', '2027-01-06'].entries()) await at('2027-01-04', `1${i}:00`, [event('leave', a, addDaysYmd(a, 2))]);
    expect(mails()).toEqual([soon(20, 22), soon(6, 8)]);
    await eveningsUntil('2027-01-22');
    expect(mails()).toHaveLength(5);
    expect(eves()).toEqual(['Wednesday 6 January', 'Monday 11 January', 'Wednesday 20 January']);
  });

  it('an event with times, whose last day comes into the three weeks later, is told once; made longer, again', async () => {
    await at('2027-01-04', '09:00', [timed('trip', '2027-01-18', '08:00', '2027-01-27', '18:00')]);
    fake.table('availability').push(day('2027-01-26'));
    await at('2027-01-05', '00:15');
    fake.table('availability').push(day('2027-01-27'));
    await at('2027-01-06', '00:15');
    expect(stored('2027-01-27')).toEqual([]);
    expect(mails()).toEqual([soon(18, 26)]);
    fake.table('availability').push(day('2027-01-28'));
    await at('2027-01-07', '00:15', [timed('trip', '2027-01-18', '08:00', '2027-01-28', '18:00')]);
    await at('2027-01-07', '00:35');
    expect(mails()).toEqual([soon(18, 26), soon(18, 28)]);
  });

  it('a last day that had an hour left when it was told, and is closed since: told', async () => {
    await at('2027-01-04', '09:00', [timed('trip', '2027-01-18', '08:00', '2027-01-20', '10:00')]);
    await at('2027-01-05', '09:00', [timed('trip', '2027-01-18', '08:00', '2027-01-20', '18:00')]);
    told(soon(18, 19), soon(18, 20));
  });

  it('declined, it closes its two ends: each is named, not the days between', async () => {
    await at('2027-01-04', '09:00', [{ ...timed('no', '2027-01-11', '08:00', '2027-01-14', '18:00'), attendees: [{ self: true, responseStatus: 'declined' }] }]);
    for (const time of ['09:20', '09:40', '10:00']) await at('2027-01-04', time);
    told(soon(11), soon(14));
  });
});

it('a program that read the row before another one sent, and goes on 12 minutes later, sends nothing (criterion 7)', async () => {
  leave();
  const { supabaseAdmin } = require('../config/supabase');
  const real = supabaseAdmin.from.bind(supabaseAdmin);
  const gate = () => { let go; const wait = new Promise((r) => { go = r; }); return { go, wait }; };
  const [sending, written, arrived, sent] = [gate(), gate(), gate(), gate()];
  let second = false;
  const slow = (q, before) => { const then = q.then; q.then = (a, b) => before().then(() => then.call(q, a, b)); return q; };
  jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
    const q = real(name);
    if (name === 'calendar_closed_notices' && !second) {
      const { update } = q;
      q.update = (patch) => (patch.sending_at ? slow(update.call(q, patch), () => { sending.go(); return written.wait; }) : update.call(q, patch));
    }
    return name === 'sessions' && second ? slow(q, () => { arrived.go(); return sent.wait; }) : q; // it has read the notices by then
  });
  const one = run('2027-01-04', '09:00');
  await sending.wait;
  second = true;
  const two = run('2027-01-04', '09:12');
  await arrived.wait;
  written.go();
  await one;
  sent.go();
  await two;
  told(SOON);
});

it('a database without the tables: the job does nothing and says so once', async () => {
  jest.resetModules(); // a process that has not seen the tables yet
  const db = require('./support/fakeSupabase.cjs');
  const { sendClosedDayNotices: job } = require('../services/closedDayNotices');
  db.reset({ psychologists: [asha()] });
  const missing = { code: 'PGRST205', message: "Could not find the table 'public.calendar_closed_days' in the schema cache" };
  db.failNext('calendar_closed_days', 'select', missing);
  expect(await job()).toEqual({ success: true, reason: 'no-tables' });
  db.failNext('calendar_closed_days', 'select', missing);
  expect(await job()).toEqual({ success: true, reason: 'no-tables' });
  expect(mockLog.warn).toHaveBeenCalledTimes(1);
  db.failNext('calendar_closed_days', 'select', { code: '57014', message: 'timeout' });
  await expect(job()).rejects.toMatchObject({ code: '57014' });
});
