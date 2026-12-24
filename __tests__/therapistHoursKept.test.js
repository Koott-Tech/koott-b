/**
 * A therapist's own hours (availability.time_slots) are never lost by saving, cleaning or blocking.
 * GET /api/psychologists/availability leaves out hours that are booked, blocked or taken in the
 * Google Calendar; koott-f's page sends that shorter list back. Through the real routes, the rows as
 * PostgREST answers them (support/pagedDatabase.cjs), the calendar mocked: nobody contacts Google.
 */
process.env.JWT_SECRET ||= 'made-up';
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const mockGoogle = { getBusyTimeSlots: jest.fn(), syncCalendarEvents: jest.fn(), hasTimeConflict: jest.fn(async () => false) };
jest.mock('../utils/googleCalendarService', () => mockGoogle);
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/timeBlockingService', () => {
  class Mirror {}
  Mirror.sixMonthHorizon = () => ({ date: '2027-06-01' });
  const off = async () => ({ success: false, error: 'not connected' });
  return Object.assign(new Mirror(), { createRecurringBlockCalendarEvent: off, createDateBlockCalendarEvent: off, deleteRecurringBlockCalendarEvent: off, deleteBlockCalendarEvent: off });
});
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());

const express = require('express');
const request = require('supertest');
const db = require('./support/pagedDatabase.cjs');
const { uuid, THERAPIST, call } = require('./support/manyRows.cjs');
const { addDaysYmd, todayIst, istWallTime } = require('../utils/istDate');
const psychologist = require('../controllers/psychologistController');
const blocks = require('../controllers/therapistBlocksController');
const staff = require('../controllers/availabilityController');
const admin = require('../controllers/adminController');
const { validateAvailability, validateAvailabilityChange } = require('../utils/validation');
const { getBookableSlots } = require('../utils/sessionSlots');
const { saveWorkingHours } = require('../utils/workingHours');
const { addNextDayAvailability } = require('../utils/defaultAvailabilityService');
const { hourOf } = require('../utils/dayHours');
const calendarHours = require('../utils/availabilityCalendarService');
const calendarSync = require('../services/calendarSyncService');

const ASHA = THERAPIST.Asha;
const BINA = THERAPIST.Bina;
const DAY = addDaysYmd(todayIst(), 9);
const WEEKDAY = new Date(`${DAY}T12:00:00Z`).getUTCDay();
const LABELS = ['9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM'];
const ALL = ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00'];
const T0 = '2026-01-01T00:00:00+00:00';

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.user = { id: req.get('who') || ASHA, role: 'psychologist' }; next(); });
app.get('/availability', psychologist.getAvailability);
app.post('/availability', validateAvailability, psychologist.addAvailability);
app.put('/availability', validateAvailabilityChange, psychologist.updateAvailability);
app.post('/availability/clean-duplicates', psychologist.cleanDuplicateHours);
app.post('/recurring-blocks', psychologist.addRecurringBlock);
app.delete('/recurring-blocks/:blockId', psychologist.deleteRecurringBlock);
app.post('/date-blocks', blocks.addDateBlock);
app.delete('/date-blocks/:blockId', blocks.deleteDateBlock);

let busy;
const event = (from, to, title = 'Dentist', day = DAY) => ({ start: istWallTime(day, from), end: istWallTime(day, to), title, status: 'confirmed' });
const day = (who, time_slots, more = {}) => ({ id: uuid(`day ${who} ${more.date || DAY}`), psychologist_id: who, date: DAY, time_slots, is_available: true, created_at: T0, updated_at: T0, ...more });
const session = (time, more = {}) => ({ id: uuid(`session ${time}`), psychologist_id: ASHA, client_id: uuid('client'), status: 'booked', session_type: 'Individual Session', scheduled_date: DAY, scheduled_time: `${time}:00`, created_at: T0, ...more });
const week = { days: Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start: '09:00', end: '17:00' }]])) };
/** One hour booked, one taken in the calendar, one blocked every week. */
const load = (slots = LABELS, more = {}) => db.load({
  psychologists: [ASHA, BINA].map((id) => ({ id, first_name: 'Asha', last_name: 'Varma', designation: 'Psychologist', is_active: true, working_hours: week, google_calendar_credentials: { access_token: 'made-up' } })),
  availability: [day(ASHA, slots), day(BINA, [...LABELS, '9:00 AM'])],
  sessions: [session('11:00')], assessment_sessions: [], slot_events: [], slot_locks: [], psychologist_date_blocks: [],
  psychologist_recurring_blocks: [{ id: uuid('block'), psychologist_id: ASHA, day_of_week: WEEKDAY, block_entire_day: false, time_slots: ['15:00'], created_at: T0 }],
  ...more,
});
beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());
beforeEach(() => {
  busy = [event('13:00', '14:00'), event('11:00', '11:50', 'Koott session')];
  mockGoogle.getBusyTimeSlots.mockImplementation(async () => ({ busySlots: busy }));
  load();
});
afterEach(() => { // another therapist's day never changes
  expect(db.rows('availability').filter((d) => d.psychologist_id === BINA)).toEqual([day(BINA, [...LABELS, '9:00 AM'])]);
});

const row = (date = DAY) => db.rows('availability').find((d) => d.psychologist_id === ASHA && d.date === date);
const stored = (date) => row(date).time_slots.map((s) => hourOf(s) || s).sort();
const events = () => db.rows('slot_events').filter((e) => e.source !== 'block').map((e) => `${e.event} ${e.slot_time.slice(0, 5)}`).sort();
const shown = async () => (await request(app).get('/availability').query({ date: DAY })).body.data.availability[0].time_slots;
const put = (body) => request(app).put('/availability').send({ date: DAY, ...body });
const offered = async (who = ASHA) => (await getBookableSlots(who, DAY, DAY)).flatMap((d) => d.slots.map((s) => s.time.slice(0, 5)));
const cancel = () => { db.table('sessions')[0].status = 'cancelled'; busy = busy.filter((e) => e.title !== 'Koott session'); return calendarHours.restoreAvailabilitySlot(ASHA, DAY, '11:00:00'); };
/** The session is cancelled: its hour is free again, for the therapist and for a client. */
const freeAgain = async () => {
  await cancel();
  expect(await shown()).toContain('11:00');
  expect(await offered()).toContain('11:00');
};
const VISIBLE = ['09:00', '10:00', '12:00', '14:00', '16:00'];

describe('what the page is shown, and today\'s way of saving it', () => {
  test('booked, calendar and blocked hours are not shown; the times as 09:00', async () => {
    const res = await request(app).get('/availability').query({ date: DAY });
    expect(res.body.data.availability[0]).toMatchObject({ time_slots: VISIBLE, external_events: 2, booked_sessions: 1, google_calendar_blocked: 1 });
    expect(res.body.data.availability[0].blocked_slots.sort()).toEqual(['11:00', '13:00']);
    // An assessment takes its hour too
    load(LABELS, { sessions: [], assessment_sessions: ['booked', 'reserved', 'cancelled'].map((status, i) => session(['09:00', '10:00', '14:00'][i], { status })) });
    expect(await shown()).toEqual(['12:00', '14:00', '16:00']);
    // 10 in the evening is not 10 in the morning
    load(['10:00 AM', '10:00 PM', 'noon']);
    busy = [event('10:00', '11:00')];
    expect(await shown()).toEqual(['22:00', 'noon']);
    // Without a date: the calendar is asked for the last day listed too
    load();
    const all = await request(app).get('/availability');
    expect(all.body.data.availability[0].time_slots.length).toBeGreaterThan(0);
    expect(mockGoogle.getBusyTimeSlots.mock.calls.pop()[2] >= istWallTime(DAY, '23:59:59')).toBe(true);
  });

  test('"Clean Duplicates" of today: the shown list sent back closes nothing', async () => {
    const res = await put({ time_slots: await shown() });
    expect([res.status, res.body.data.blocked_count, stored(), events()]).toEqual([200, 0, ALL, []]);
    await freeAgain();
  });

  test('an hour added and one taken away: only these two change', async () => {
    const list = await shown();
    const res = await put({ time_slots: [...list.filter((t) => t !== '09:00'), '18:00'] });
    expect([res.status, stored(), events()]).toEqual([200, [...ALL.slice(1), '18:00'], ['closed 09:00', 'opened 18:00']]);
    await freeAgain();
  });

  test('a new hour that is taken in the calendar is left out and named; one that is stored is not asked about', async () => {
    busy.push(event('18:00', '19:00'));
    const res = await put({ time_slots: [...ALL, '18:00', '19:00'] });
    expect(res.body.data).toMatchObject({ blocked_slots: ['18:00'], blocked_count: 1 });
    expect([stored(), events()]).toEqual([[...ALL, '19:00'], ['opened 19:00']]);
  });

  test('a double and a wrongly written entry', async () => {
    load(['9:00 AM', '09:00', '11:00', '11:00 AM', 'lunch', '3:00 pm']);
    expect(await shown()).toEqual(['09:00', '09:00', 'lunch']);
    await put({ time_slots: ['09:00'] });
    expect([row().time_slots, events()]).toEqual([['09:00', '11:00', '15:00', 'lunch'], []]);
    await freeAgain();
  });

  test('the calendar cannot be read just now: a missing hour may be a hidden one, so nothing is saved', async () => {
    mockGoogle.getBusyTimeSlots.mockResolvedValue({ busySlots: [], failed: 'failed' });
    const res = await put({ time_slots: VISIBLE });
    expect([res.status, res.body.code, stored(), events()]).toEqual([503, 'CALENDAR_UNREADABLE', ALL, []]);
    expect((await put({ time_slots: [...ALL, '18:00'] })).status).toBe(200); // nothing is missing
    // Not connected any more: the page shows every hour then
    mockGoogle.getBusyTimeSlots.mockResolvedValue({ busySlots: [], failed: 'disconnected' });
    expect((await put({ time_slots: VISIBLE })).status).toBe(200);
    expect(stored()).toEqual([...VISIBLE, '11:00', '15:00'].sort());
  });

  test.each([['sessions'], ['assessment_sessions'], ['psychologist_recurring_blocks'], ['availability']])('a failed read of %s is an error and saves nothing', async (table) => {
    db.fail({ table, on: 1 });
    expect((await put({ time_slots: VISIBLE })).status).toBe(500);
    expect([stored(), events()]).toEqual([ALL, []]);
    await db.quiet(); // the calendar's own read of the blocks may still be on its way: not into the next test
  });

  test('an assessment hides and keeps its hour as a session does', async () => {
    load(LABELS, { sessions: [], assessment_sessions: [{ ...session('11:00'), status: 'reserved' }] });
    expect(await shown()).not.toContain('11:00');
    await put({ time_slots: await shown() });
    expect(stored()).toEqual(ALL);
  });
});

describe('PUT { add, remove }', () => {
  test('only the hours named change; the others stay as they are stored', async () => {
    const res = await put({ add: ['18:00'], remove: ['10:00'] });
    expect(res.status).toBe(200);
    expect(row().time_slots).toEqual([...LABELS.filter((t) => t !== '10:00 AM'), '18:00']);
    expect(events()).toEqual(['closed 10:00', 'opened 18:00']);
    await freeAgain();
  });

  test('a hidden hour can be taken away on purpose, and then does not come back', async () => {
    await put({ remove: ['11:00 AM'] });
    await cancel();
    expect([stored(), events(), await offered()]).toEqual([ALL.filter((t) => t !== '11:00'), ['closed 11:00'], expect.not.arrayContaining(['11:00'])]);
  });

  test('the same hour in another form, one that is there, one that is not: nothing changes, no error', async () => {
    const was = row();
    for (const body of [{ add: ['9:00 AM'] }, { add: ['09:00'] }, { remove: ['20:00'] }, { add: [], remove: [] }, { add: ['11:00', '13:00', '15:00'] }]) {
      const res = await put(body);
      expect([res.status, res.body.data.time_slots, res.body.data.blocked_count]).toEqual([200, LABELS, 0]);
    }
    expect([row(), events()]).toEqual([was, []]);
  });

  test('a double goes with its hour; an entry that is no time stays', async () => {
    load(['9:00 AM', '09:00', 'lunch', '10:00']);
    await put({ remove: ['09:00'] });
    expect(row().time_slots).toEqual(['lunch', '10:00']);
  });

  test('the calendar is asked for added hours only', async () => {
    busy.push(event('18:00', '19:00'));
    const res = await put({ add: ['18:00', '19:00'], remove: ['13:00'] });
    expect(res.body).toMatchObject({ data: { blocked_slots: ['18:00'], blocked_count: 1 }, message: expect.stringContaining('1 slot(s) blocked') });
    expect(events()).toEqual(['closed 13:00', 'opened 19:00']);
    mockGoogle.getBusyTimeSlots.mockClear();
    await put({ remove: ['19:00'] });
    expect(mockGoogle.getBusyTimeSlots).not.toHaveBeenCalled();
  });

  test('a day that is not there is made when an hour is added, and only then', async () => {
    const other = addDaysYmd(DAY, 1);
    expect((await put({ date: other, remove: ['10:00'] })).body.data.time_slots).toEqual([]);
    expect(row(other)).toBeUndefined();
    const res = await put({ date: other, add: ['10:00', '11:00'] });
    expect([res.status, row(other).time_slots, events()]).toEqual([200, ['10:00', '11:00'], ['created 10:00', 'created 11:00']]);
  });

  test.each([
    ['nothing', {}], ['an empty list of the page', { time_slots: [] }], ['both ways', { time_slots: ['09:00'], add: ['10:00'] }], ['both ways, empty', { time_slots: ['09:00'], remove: [] }],
    ['one hour in both lists', { add: ['09:00'], remove: ['9:00 AM'] }], ['no time', { add: ['25:00'] }], ['no list', { add: '09:00' }], ['no text', { remove: [9] }],
    ['a list the page never sends', { time_slots: ['9:00 AM'] }], ['no date', { date: 'soon', add: ['09:00'] }], ['null', { add: null }],
  ])('%s: 400, nothing changes', async (_name, body) => {
    expect((await put(body)).status).toBe(400);
    expect([row().time_slots, events()]).toEqual([LABELS, []]);
  });
});

describe('POST /availability/clean-duplicates', () => {
  const clean = () => request(app).post('/availability/clean-duplicates');

  test('doubles go, times are written one way, what is no time stays, no hour is closed; a second time nothing', async () => {
    load(['9:00 AM', '09:00', '9:00', '11:00 AM', 'lunch', '25:00', '3:00 pm', '13:00']);
    expect((await clean()).body.data).toEqual({ days_changed: 1 });
    expect(row().time_slots).toEqual(['09:00', '11:00', 'lunch', '25:00', '15:00', '13:00']);
    const was = row();
    expect((await clean()).body.data).toEqual({ days_changed: 0 });
    expect([row(), db.rows('slot_events')]).toEqual([was, []]);
    await freeAgain();
  });

  test('all days, above 1,000 too, and an empty day', async () => {
    const many = Array.from({ length: 1205 }, (_, i) => day(ASHA, i % 2 ? ['09:00', '09:00'] : ['09:00'], { date: addDaysYmd('2023-01-01', i) }));
    load([], { availability: [day(ASHA, null, { id: uuid('empty') }), ...many, day(BINA, [...LABELS, '9:00 AM'])] });
    expect((await clean()).body.data).toEqual({ days_changed: 602 });
    expect(db.rows('availability').filter((d) => d.psychologist_id === ASHA && d.time_slots?.length > 1)).toEqual([]);
  });

  test('an hour that comes into the day meanwhile stays, before any request', async () => {
    const messy = ['9:00 AM', '09:00', '10:00'];
    load(messy);
    await clean();
    const asked = db.requests.length;
    expect(asked).toBe(2);
    for (let on = 1; on <= asked; on += 1) {
      load(messy);
      db.interrupt(on, () => Object.assign(db.table('availability')[0], { time_slots: [...messy, '5:00 PM'], updated_at: '2026-12-01T00:00:00+00:00' }));
      await clean();
      expect([on, row().time_slots]).toEqual([on, ['09:00', '10:00', '17:00']]);
    }
  });

  test('a failed read or save is an error', async () => {
    db.fail({ table: 'availability' });
    expect((await clean()).status).toBe(500);
    db.fail({ table: 'availability', op: 'update' });
    expect((await clean()).status).toBe(500);
  });
});

describe('two at once', () => {
  // The session is cancelled, or one is booked, before each request of the save
  test.each([['today\'s list', { time_slots: [...VISIBLE.slice(1), '18:00'] }], ['add and remove', { add: ['18:00'], remove: ['09:00'] }]])('%s: neither the hour nor the booking is lost', async (_name, body) => {
    await put(body);
    const asked = db.requests.length;
    const expected = [...ALL.slice(1), '18:00'];
    for (let on = 2; on <= asked; on += 1) {
      load();
      busy = [event('13:00', '14:00')];
      // The first reads go out together; the page read the day before the session was cancelled
      if (on > 6) {
        db.interrupt(on, cancel);
        await put(body);
        expect([on, stored()]).toEqual([on, expected]);
        expect(await offered()).toContain('11:00');
        load();
      }
      db.interrupt(on, () => { db.table('sessions').push(session('12:00')); });
      await put(body);
      expect([on, stored(), db.rows('sessions').filter((s) => s.status === 'booked').length]).toEqual([on, expected, 2]);
    }
  });

  test('an hour given back to the day between its read and its save stays', async () => {
    const body = { add: ['18:00'], remove: ['09:00'] };
    await put(body);
    const asked = db.requests.findIndex((r) => r.op === 'update') + 1;
    load();
    db.interrupt(asked, () => Object.assign(db.table('availability')[0], { time_slots: [...LABELS, '5:00 PM'], updated_at: '2026-12-01T00:00:00+00:00' }));
    await put(body);
    expect(stored()).toEqual([...ALL.slice(1), '17:00', '18:00']);
  });

  test('a day that never stops changing: 409, nothing saved', async () => {
    let n = 0;
    const change = () => { n += 1; db.table('availability')[0].updated_at = `2026-12-01T00:00:${String(n).padStart(2, '0')}+00:00`; db.interrupt(1, change); };
    db.interrupt(1, change);
    const res = await put({ add: ['18:00'] });
    expect([res.status, res.body.code, stored(), events()]).toEqual([409, 'DAY_CHANGED', ALL, []]);
  });
});

describe('weekly and date blocks', () => {
  const block = (time_slots) => request(app).post('/recurring-blocks').send({ day_of_week: WEEKDAY, block_entire_day: !time_slots, time_slots });
  const unblock = () => request(app).delete(`/recurring-blocks/${db.rows('psychologist_recurring_blocks')[0].id}`);
  /** No block yet, and nothing in the calendar but the session: an appointment would keep its hour out. */
  const without = (more = {}) => { busy = busy.filter((e) => e.title !== 'Dentist'); load([...LABELS, '9:00 PM'], { psychologist_recurring_blocks: [], ...more }); };

  test('all the hours come back, also one outside the usual week; one the therapist closed does not', async () => {
    without();
    await put({ remove: ['10:00'] });
    expect((await block()).status).toBe(200);
    expect([stored(), await offered()]).toEqual([[], []]);
    await put({ add: ['18:00'] });
    expect((await unblock()).status).toBe(200);
    expect(stored()).toEqual([...ALL.filter((t) => t !== '10:00'), '18:00', '21:00']);
    await freeAgain();
  });

  test('a changed block gives back the hours that only the old one covered', async () => {
    without();
    await block(['09:00', '10:00']);
    expect(stored()).toEqual([...ALL.slice(2), '21:00']);
    await block(['10:00', '21:00']);
    expect(stored()).toEqual(['09:00', ...ALL.slice(2)]);
    await unblock();
    expect(stored()).toEqual([...ALL, '21:00']);
  });

  test('a day made while the block was there gets its hours from the week', async () => {
    without({ availability: [day(BINA, [...LABELS, '9:00 AM'])] });
    const far = addDaysYmd(todayIst(), 21);
    db.table('psychologist_recurring_blocks').push({ id: uuid('b'), psychologist_id: ASHA, day_of_week: new Date(`${far}T12:00:00Z`).getUTCDay(), block_entire_day: false, time_slots: ['09:00'], created_at: T0 });
    db.table('psychologist_date_blocks').push({ id: uuid('d'), psychologist_id: ASHA, date: far, block_entire_day: false, time_slots: ['16:00'], created_at: T0 });
    db.table('psychologists').pop();
    await addNextDayAvailability();
    expect(stored(far)).toEqual(ALL.slice(1, -1));
    await unblock();
    expect((await request(app).delete(`/date-blocks/${uuid('d')}`)).status).toBe(200);
    expect(stored(far)).toEqual(ALL);
  });

  test('a date block that is taken away opens no hour that was missing before it', async () => {
    without({ availability: [day(ASHA, ['10:00']), day(BINA, [...LABELS, '9:00 AM'])], psychologist_date_blocks: [{ id: uuid('d'), psychologist_id: ASHA, date: DAY, block_entire_day: true, time_slots: null, created_at: '2026-02-01T00:00:00+00:00' }] });
    await request(app).delete(`/date-blocks/${uuid('d')}`);
    expect(stored()).toEqual(['10:00']);
  });

  test('the hours cannot be given back: the block stays, and it can be tried again', async () => {
    without();
    await block();
    db.fail({ table: 'slot_events' });
    expect((await unblock()).status).toBe(500);
    expect(db.rows('psychologist_recurring_blocks')).toHaveLength(1);
    await unblock();
    expect(stored()).toEqual([...ALL, '21:00']);
  });

  test('an hour that could not be written down is not taken out; it is not offered all the same', async () => {
    without();
    db.fail({ table: 'slot_events', op: 'upsert' });
    expect((await block(['09:00'])).status).toBe(200);
    expect(stored()).toContain('09:00');
    expect(await offered()).not.toContain('09:00');
  });

  test('new working hours during a block: the day is no day off, and the new week comes back, not the old', async () => {
    without();
    await block();
    const shorter = { days: Object.fromEntries(Object.keys(week.days).map((d) => [d, [{ start: '09:00', end: '12:00' }]])) };
    expect((await saveWorkingHours(ASHA, shorter)).success).toBe(true);
    expect(row()).toMatchObject({ time_slots: [], is_available: true });
    await unblock();
    expect(stored()).toEqual(['09:00', '10:00', '11:00']);
  });

  test('new working hours do not write a blocked hour down as closed', async () => {
    without({ psychologist_date_blocks: [{ id: uuid('d'), psychologist_id: ASHA, date: DAY, block_entire_day: false, time_slots: ['10:00'], created_at: '2026-02-01T00:00:00+00:00' }] });
    await saveWorkingHours(ASHA, week);
    expect(stored()).toEqual(ALL);
    expect(db.rows('slot_events').filter((e) => e.slot_date === DAY).map((e) => e.slot_time)).toEqual(['21:00:00']);
  });
});

describe('staff, and the calendar sync', () => {
  const body = { psychologist_id: ASHA, date: DAY };
  const user = { id: uuid('admin'), role: 'admin' };

  test('POST /availability-controller/set, on a day that is there', async () => {
    const res = await call(staff.setAvailability, { body: { ...body, time_slots: ['12:00', '18:00'] }, user });
    expect([res.statusCode, stored()]).toEqual([200, ['11:00', '12:00', '13:00', '15:00', '18:00']]);
    expect(events()).toEqual(['closed 09:00', 'closed 10:00', 'closed 14:00', 'closed 16:00', 'opened 18:00']);
    await freeAgain();
  });

  test('bulk-set and the therapist form', async () => {
    load(LABELS, { sessions: [], assessment_sessions: [session('11:00')] });
    const res = await call(staff.setBulkAvailability, { body: { psychologist_id: ASHA, availability_data: [{ date: DAY, time_slots: ['12:00'] }] }, user });
    expect([res.statusCode, stored()]).toEqual([200, ['11:00', '12:00', '13:00', '15:00']]);
    load();
    await call(admin.updatePsychologist, { params: { psychologistId: ASHA }, body: { availability: [{ date: DAY, timeSlots: { morning: ['09:00'] } }] }, user });
    expect(stored()).toEqual(['09:00', '11:00', '13:00', '15:00']);
    expect(events()).not.toContain('closed 11:00');
  });

  test('the calendar cannot be read: staff close nothing either', async () => {
    mockGoogle.getBusyTimeSlots.mockResolvedValue({ busySlots: [], failed: 'failed' });
    for (const [handler, sent] of [[staff.setAvailability, { ...body, time_slots: ['12:00'] }], [staff.setBulkAvailability, { psychologist_id: ASHA, availability_data: [{ date: DAY, time_slots: ['12:00'] }] }]]) {
      if (handler === staff.setBulkAvailability) load(LABELS, { sessions: [] });
      expect((await call(handler, { body: sent, user })).statusCode).toBe(503);
      expect(stored()).toEqual(ALL);
    }
  });

  test('both calendar syncs take out only their own hours, also when the day changes meanwhile', async () => {
    mockGoogle.syncCalendarEvents.mockImplementation(async () => ({ success: true, externalEvents: busy, syncedAt: 'now' }));
    const run = {
      staff: () => call(staff.syncGoogleCalendar, { body: { psychologist_id: ASHA, start_date: DAY, end_date: DAY }, user }),
      job: () => calendarSync.syncPsychologistCalendar(db.rows('psychologists').find((p) => p.id === ASHA)),
    };
    for (const sync of Object.values(run)) {
      load();
      await sync();
      expect(stored()).toEqual(ALL.filter((t) => !['11:00', '13:00'].includes(t)));
      const asked = db.requests.findIndex((r) => r.table === 'availability' && r.op === 'update') + 1;
      load();
      db.interrupt(asked, () => Object.assign(db.table('availability')[0], { time_slots: [...LABELS, '5:00 PM'], updated_at: '2026-12-01T00:00:00+00:00' }));
      await sync();
      expect(stored()).toEqual([...ALL.filter((t) => !['11:00', '13:00'].includes(t)), '17:00']);
    }
  });
});
