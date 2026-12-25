/**
 * A therapist's blocks are copied into the Google Calendar, and the calendar sync takes what is in
 * there out of the days. Together they close no hour for good, and open none that an appointment
 * holds. The real googleCalendarService and timeBlockingService run here; only Google's own client is
 * replaced by a calendar in memory, so nobody contacts Google.
 */
process.env.JWT_SECRET ||= 'made-up';
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => require('./support/fakeSupabase.cjs').stubModule());

const db = require('./support/pagedDatabase.cjs');
const { uuid, THERAPIST, call } = require('./support/manyRows.cjs');
const { addDaysYmd, fmtIst, todayIst } = require('../utils/istDate');
const google = require('../utils/googleCalendarService');
const mirror = require('../utils/timeBlockingService');
const sync = require('../services/calendarSyncService');
const psychologist = require('../controllers/psychologistController');
const blocks = require('../controllers/therapistBlocksController');
const staff = require('../controllers/availabilityController');
const hoursController = require('../controllers/workingHoursController');
const { getBookableSlots } = require('../utils/sessionSlots');
const { hourOf } = require('../utils/dayHours');

const ASHA = THERAPIST.Asha;
const DAY = addDaysYmd(todayIst(), 9);
const WEEKDAY = new Date(`${DAY}T12:00:00Z`).getUTCDay();
const ALL = ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00'];
const T0 = '2026-01-01T00:00:00+00:00';
const weekOf = (start, end) => ({ days: Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start, end }]])) });
const user = { id: ASHA, role: 'psychologist' };

/** Google's calendar: a weekly event is answered as its repeats, as `singleEvents` does. */
let events; let broken; let made;
const repeats = (e) => (!e.recurrence ? [e] : Array.from({ length: 4 }, (_, i) => {
  const date = addDaysYmd(DAY, (i - 1) * 7);
  const on = (t) => (t.date ? { date: t.date === e.start.date ? date : addDaysYmd(date, 1) } : { ...t, dateTime: `${date}T${t.dateTime.slice(11)}` });
  return { ...e, id: `${e.id}_${i}`, start: on(e.start), end: on(e.end) };
}));
const inIndia = (e) => ({ ...e, ...Object.fromEntries(['start', 'end'].map((k) => [k, e[k].dateTime && !/(Z|[+-]\d\d:\d\d)$/.test(e[k].dateTime) ? { dateTime: `${e[k].dateTime}+05:30` } : e[k]])) });
/** Google takes a moment: two changes of an hour are never written down in the same millisecond. */
const moment = () => new Promise((done) => { setTimeout(done, 3); });
const calendar = { events: {
  list: async () => { await moment(); if (broken) throw broken; return { data: { items: events.flatMap(repeats).map(inIndia) } }; },
  insert: async ({ resource }) => { await moment(); made += 1; const e = { ...resource, id: `event${made}`, status: 'confirmed' }; events.push(e); return { data: e }; },
  delete: async ({ eventId }) => { await moment(); events = events.filter((e) => e.id !== eventId); return {}; },
} };
const appointment = (from, to, more = {}) => ({ id: `own${from}`, status: 'confirmed', summary: 'Dentist', start: { dateTime: `${DAY}T${from}:00+05:30` }, end: { dateTime: `${DAY}T${to}:00+05:30` }, ...more });
const session = (time, status = 'booked') => ({ id: uuid(`session ${time}`), psychologist_id: ASHA, client_id: uuid('client'), status, session_type: 'Individual Session', scheduled_date: DAY, scheduled_time: `${time}:00`, created_at: T0 });

const load = (more = {}) => db.load({
  psychologists: [{ id: ASHA, first_name: 'Asha', last_name: 'Made-up', designation: 'Psychologist', is_active: true, working_hours: weekOf('09:00', '17:00'), google_calendar_credentials: { access_token: 'made-up', refresh_token: 'made-up' } }],
  availability: [{ id: uuid('day'), psychologist_id: ASHA, date: DAY, time_slots: ALL, is_available: true, created_at: T0, updated_at: T0 }],
  sessions: [], assessment_sessions: [], slot_events: [], slot_locks: [], psychologist_date_blocks: [], psychologist_recurring_blocks: [], ...more,
});
beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());
beforeEach(() => { events = []; broken = null; made = 0; google.calendar = calendar; mirror.calendar = calendar; load(); });

const stored = () => db.rows('availability').find((d) => d.date === DAY).time_slots.map(hourOf).sort();
const offered = async () => (await getBookableSlots(ASHA, DAY, DAY)).flatMap((d) => d.slots.map((s) => s.time.slice(0, 5)));
const less = (...hours) => ALL.filter((h) => !hours.includes(h));
const SYNCS = {
  job: () => sync.syncPsychologistCalendar(db.rows('psychologists')[0]),
  staff: () => call(staff.syncGoogleCalendar, { body: { psychologist_id: ASHA, start_date: todayIst(), end_date: addDaysYmd(DAY, 5) }, user: { id: uuid('admin'), role: 'admin' } }),
};
const BLOCKS = {
  date: {
    on: (time_slots) => call(blocks.addDateBlock, { user, body: { date: DAY, block_entire_day: !time_slots, time_slots } }),
    off: () => call(blocks.deleteDateBlock, { user, params: { blockId: db.rows('psychologist_date_blocks')[0].id } }),
  },
  weekly: {
    on: (time_slots) => call(psychologist.addRecurringBlock, { user, body: { day_of_week: WEEKDAY, block_entire_day: !time_slots, time_slots } }),
    off: () => call(psychologist.deleteRecurringBlock, { user, params: { blockId: db.rows('psychologist_recurring_blocks')[0].id } }),
  },
};
const saveWeek = (week = weekOf('09:00', '17:00')) => call(hoursController.updateWorkingHours, { params: { psychologistId: ASHA }, body: { workingHours: week } });
const each = Object.keys(BLOCKS).flatMap((b) => Object.keys(SYNCS).map((s) => [b, s]));

describe('a block, a calendar sync, the block away again', () => {
  test.each(each)('%s block, sync by the %s: every hour is back', async (kind, by) => {
    for (const hours of [undefined, ['10:00', '11:00', '13:00']]) {
      load(); events = [];
      expect((await BLOCKS[kind].on(hours)).statusCode).toBe(200);
      expect(events.length).toBeGreaterThan(0);
      await SYNCS[by]();
      expect(await offered()).toEqual(hours ? less(...hours) : []);
      expect((await BLOCKS[kind].off()).statusCode).toBe(200);
      expect([stored(), events]).toEqual([ALL, []]);
      await SYNCS[by]();
      expect(await offered()).toEqual(ALL);
    }
  });

  test('a whole day is that day in India: the night after it stays open', async () => {
    const night = { id: uuid('next'), psychologist_id: ASHA, date: addDaysYmd(DAY, 1), time_slots: ['01:00', '09:00'], is_available: true, created_at: T0, updated_at: T0 };
    for (const by of Object.values(SYNCS)) {
      load(); events = []; db.table('availability').push({ ...night }); db.table('availability')[0].time_slots = ['01:00', ...ALL];
      await BLOCKS.date.on(); await by();
      expect(await offered()).toEqual([]);
      expect(db.rows('availability')[1]).toEqual(night);
      await BLOCKS.date.off();
      expect(stored()).toEqual(['01:00', ...ALL]);
    }
  });

  test('an hour that staff add during a weekly block comes through the sync', async () => {
    await BLOCKS.weekly.on();
    await call(staff.setAvailability, { user: { id: uuid('admin'), role: 'admin' }, body: { psychologist_id: ASHA, date: DAY, time_slots: ['18:00'] } });
    expect(stored()).toEqual(['18:00']);
    await SYNCS.job(); await BLOCKS.weekly.off();
    expect(stored()).toEqual([...ALL, '18:00']);
  });

  test('an hour that the therapist closed before stays closed', async () => {
    load({ slot_events: [{ id: uuid('e'), psychologist_id: ASHA, slot_date: DAY, slot_time: '12:00:00', event: 'closed', source: 'page', occurred_at: T0 }] });
    db.table('availability')[0].time_slots = less('12:00');
    await BLOCKS.date.on(); await SYNCS.job(); await BLOCKS.date.off();
    expect(stored()).toEqual(less('12:00'));
  });

  test.each(Object.keys(BLOCKS))('a %s block replaced by another gives back all hours that only the old one covered', async (kind) => {
    await BLOCKS[kind].on(['09:00', '10:00', '13:00']);
    await SYNCS.job();
    expect((await BLOCKS[kind].on(['10:00', '16:00'])).statusCode).toBe(200);
    expect(await offered()).toEqual(less('10:00', '16:00'));
    expect(stored()).toEqual(expect.arrayContaining(['09:00', '13:00']));
    // A weekly block took them out, so they are opened again; 10:00 not before the new block goes too
    expect(db.rows('slot_events').filter((e) => e.event === 'opened').map((e) => e.slot_time).sort()).toEqual(kind === 'weekly' ? ['09:00:00', '13:00:00'] : []);
    await BLOCKS[kind].off();
    expect(stored()).toEqual(ALL);
  });

  test('hours given back are written down as opened by the block', async () => {
    await BLOCKS.weekly.on(['10:00', '11:00']);
    await BLOCKS.weekly.off();
    const opened = db.rows('slot_events').filter((e) => e.event === 'opened').map((e) => [e.slot_time, e.source, e.slot_date]);
    expect(opened.sort()).toEqual([['10:00:00', 'block', DAY], ['11:00:00', 'block', DAY]]);
    // So an hour the therapist closes later is not taken for one that a block took out
    await call(psychologist.updateAvailability, { user, body: { date: DAY, remove: ['10:00'] } });
    await BLOCKS.weekly.on(['11:00']); await BLOCKS.weekly.off();
    expect(stored()).toEqual(less('10:00'));
  });

  /** What `change` does happens after Google answered the sync, and before the sync saves. */
  const during = async (by, change) => {
    let answer; const list = jest.spyOn(calendar.events, 'list').mockImplementationOnce(async () => { answer = { data: { items: events.flatMap(repeats).map(inIndia) } }; list.mockRestore(); await change(); return answer; });
    await SYNCS[by]();
    expect(answer.data.items.length).toBeGreaterThan(0);
  };

  test.each(each)('a %s block taken away while the sync by the %s runs: every hour is there', async (kind, by) => {
    await BLOCKS[kind].on();
    await during(by, async () => expect((await BLOCKS[kind].off()).statusCode).toBe(200));
    expect(await offered()).toEqual(ALL);
  });

  test('a sync while the block is being saved: its event is there, the block not yet', async () => {
    const waiting = { ...(await BLOCKS.date.on(['10:00'])).body.data };
    db.table('psychologist_date_blocks').pop();
    // First it cannot be written down that the hour goes: then it stays
    db.fail({ table: 'slot_events', op: 'upsert' });
    await SYNCS.job();
    expect(stored()).toEqual(ALL);
    await SYNCS.job();
    expect(stored()).toEqual(less('10:00'));
    db.table('psychologist_date_blocks').push(waiting);
    await BLOCKS.date.off();
    expect(await offered()).toEqual(ALL);
  });

  test('a block whose event was moved in Google closes the hour it was moved to, too', async () => {
    await BLOCKS.date.on(['10:00']);
    Object.assign(events[0], { start: { dateTime: `${DAY}T15:00:00` }, end: { dateTime: `${DAY}T16:00:00` } });
    await SYNCS.job();
    expect(await offered()).toEqual(less('10:00', '15:00'));
  });

  test.each(Object.keys(BLOCKS))('the week saved during a %s block: the hours are there when the block goes', async (kind) => {
    await BLOCKS[kind].on(); await SYNCS.job();
    expect((await saveWeek()).statusCode).toBe(200);
    expect(await offered()).toEqual([]);
    await BLOCKS[kind].off();
    expect(await offered()).toEqual(ALL);
  });

  test('a day made during two blocks: the one that goes first gives back what the other still hides', async () => {
    load({ availability: [{ id: uuid('day'), psychologist_id: ASHA, date: DAY, time_slots: ['09:00'], is_available: true, created_at: T0, updated_at: T0 }] });
    await BLOCKS.date.on(['11:00', '12:00']); await BLOCKS.weekly.on(ALL.slice(1));
    await BLOCKS.weekly.off();
    expect(await offered()).toEqual(less('11:00', '12:00'));
    await BLOCKS.date.off();
    expect(await offered()).toEqual(ALL);
  });

  test('two blocks over one hour: it is offered when both are gone', async () => {
    await BLOCKS.weekly.on(['10:00', '11:00']); await BLOCKS.date.on(['11:00', '12:00']); await SYNCS.job();
    await BLOCKS.weekly.off();
    expect(await offered()).toEqual(less('11:00', '12:00'));
    await SYNCS.job(); await BLOCKS.date.off();
    expect(await offered()).toEqual(ALL);
  });
});

describe('a day that a person made with hours of their own', () => {
  const hours = ['09:00', '10:00', '11:00'];
  const admin = { id: uuid('admin'), role: 'admin' };
  const MAKE = {
    'the page': () => call(psychologist.addAvailability, { user, body: { date: DAY, time_slots: hours } }),
    add: () => call(psychologist.updateAvailability, { user, body: { date: DAY, add: hours } }),
    ...Object.fromEntries(['hr', 'operations', 'superadmin'].map((role) => [role, () => call(staff.setAvailability, { user: { ...admin, role }, body: { psychologist_id: ASHA, date: DAY, time_slots: hours } })])),
    'hr, many days': () => call(staff.setBulkAvailability, { user: { ...admin, role: 'hr' }, body: { psychologist_id: ASHA, availability_data: [{ date: DAY, time_slots: hours }] } }),
    staff: () => call(staff.setAvailability, { user: admin, body: { psychologist_id: ASHA, date: DAY, time_slots: hours } }),
    'staff, many days': () => call(staff.setBulkAvailability, { user: admin, body: { psychologist_id: ASHA, availability_data: [{ date: DAY, time_slots: hours }] } }),
  };
  test.each(Object.keys(MAKE))('made by %s: a block on and off opens nothing else', async (how) => {
    for (const [kind, blocked] of [['weekly', undefined], ['weekly', ['12:00']], ['weekly', ['11:00', '12:00']], ['date', undefined]]) {
      load({ availability: [] }); events = [];
      expect((await MAKE[how]()).statusCode).toBeLessThan(300);
      await BLOCKS[kind].on(blocked); await SYNCS.job(); await BLOCKS[kind].off();
      expect(stored()).toEqual(hours);
    }
    // Made while the block was there
    load({ availability: [] }); events = [];
    await BLOCKS.weekly.on(['14:00']); await MAKE[how](); await BLOCKS.weekly.off();
    expect(stored()).toEqual(hours);
  });

  test('the usual week saved over it: from then on it follows the week', async () => {
    load({ availability: [] });
    await MAKE.staff();
    await BLOCKS.weekly.on(['16:00']); await saveWeek(); await BLOCKS.weekly.off();
    expect(stored()).toEqual(ALL);
  });
});

describe('which events are the copy of a block', () => {
  // Every text that a block's event was ever given: koott-b, the live site, and the live site under its first name
  const TEXTS = [
    ...['date', 'weekly'].flatMap((kind) => [[kind, undefined, 'as it is written today'], [kind, ['10:00'], 'as it is written today']]),
    ['date', undefined, 'Blocked by psychologist - Blocked. Synced from Koott.'],
    ['date', ['10:00'], 'Blocked by psychologist - Family\nand a second line. Synced from Koott.'],
    ['weekly', ['10:00'], 'Recurring block by psychologist - Recurring block. Synced from Koott.'],
    ['weekly', undefined, 'Recurring block by psychologist - Recurring block. Synced from Koott.'],
    ['weekly', undefined, 'Recurring block by psychologist (e.g. leave) - Recurring block. Synced from Koott.'],
    ['weekly', ['10:00'], 'Recurring block by psychologist - Recurring block. Synced from Little Care.'],
    ['weekly', undefined, 'Recurring block by psychologist (e.g. leave) - Recurring block. Synced from Little Care.'],
  ];
  const table = { date: 'psychologist_date_blocks', weekly: 'psychologist_recurring_blocks' };
  /** The hours are still in the day, as after a block of the live site that could not take them out. */
  const inTheDay = () => { db.table('availability')[0].time_slots = ALL; db.table('slot_events').length = 0; };

  test.each(TEXTS)('%s block of %s, known by its text: %s', async (kind, hours, text) => {
    await BLOCKS[kind].on(hours);
    if (/^(Bl|Rec)/.test(text)) events.forEach((e) => { e.description = text; });
    db.table(table[kind])[0].google_calendar_event_id = null;
    inTheDay();
    await SYNCS.job();
    await BLOCKS[kind].off();
    expect(stored()).toEqual(ALL);
  });

  test.each(Object.keys(BLOCKS))('a %s block whose text the therapist changed in Google is known by its id', async (kind) => {
    for (const hours of [undefined, ['10:00', '14:00']]) {
      load(); events = [];
      await BLOCKS[kind].on(hours);
      events.forEach((e) => { e.description = 'Holiday with the family'; e.summary = 'Away'; });
      inTheDay();
      await SYNCS.job(); await BLOCKS[kind].off();
      expect(stored()).toEqual(ALL);
    }
  });

  test.each([
    'Session with a client. Synced from Koott.',
    'Koott team meeting',
    'Time blocked by psychologist - Dentist', // from before there were blocks: none belongs to it
    'Call about: Recurring block by psychologist - Leave. Synced from Koott.',
    'Blocked by psychologist - Leave',
    null,
  ])('an appointment, not a block: %s', async (description) => {
    events = [appointment('13:00', '14:00', { description })];
    await BLOCKS.weekly.on(); await SYNCS.job(); await BLOCKS.weekly.off();
    expect(stored()).toEqual(less('13:00'));
    expect(db.rows('slot_events').filter((e) => e.event === 'opened').map((e) => e.slot_time)).not.toContain('13:00:00');
  });

  test('another event whose id only begins like a block\'s is not that block', async () => {
    await BLOCKS.date.on(['10:00']);
    events.push(appointment('13:00', '14:00', { id: `${events[0].id}1` }));
    await SYNCS.job(); await BLOCKS.date.off();
    expect(await offered()).toEqual(less('13:00'));
    expect(db.rows('slot_events').map((e) => e.slot_time)).not.toContain('13:00:00'); // taken by no block
  });

  test('a block whose event was moved: the hour it lies on does not open when another block goes', async () => {
    await BLOCKS.date.on(['10:00']);
    Object.assign(events[0], { description: 'moved', start: { dateTime: `${DAY}T15:00:00` }, end: { dateTime: `${DAY}T16:00:00` } });
    await BLOCKS.weekly.on(['14:00', '15:00']); await BLOCKS.weekly.off();
    expect(await offered()).toEqual(less('10:00', '15:00'));
  });
});

describe('an appointment in the calendar', () => {
  const WAYS = {
    'weekly block on and off': async () => { await BLOCKS.weekly.on(); return BLOCKS.weekly.off(); },
    'date block on and off': async () => { await BLOCKS.date.on(); await SYNCS.job(); return BLOCKS.date.off(); },
    'the usual week saved again': () => saveWeek(),
  };
  test.each(Object.keys(WAYS))('%s does not open its hour', async (way) => {
    events = [appointment('13:15', '13:45')];
    await SYNCS.job();
    expect(stored()).toEqual(less('13:00'));
    expect((await WAYS[way]()).statusCode).toBe(200);
    expect(await offered()).toEqual(less('13:00'));
  });

  test.each(Object.keys(BLOCKS))('made during a %s block: it keeps its hour when the block goes', async (kind) => {
    await BLOCKS[kind].on(); events.push(appointment('13:00', '14:00')); await SYNCS.job();
    await BLOCKS[kind].off();
    expect(await offered()).toEqual(less('13:00'));
  });

  test('at two in the morning in India: it belongs to that day, not to the one before', async () => {
    db.table('availability')[0].time_slots = ['02:00', '09:00'];
    events = [appointment('02:00', '03:00')];
    const page = await call(psychologist.getAvailability, { user, query: { date: DAY } });
    expect(page.body.data.availability[0]).toMatchObject({ time_slots: ['09:00'], external_events: 1, google_calendar_blocked: 1 });
  });

  test('the edges of its hour, and of its day, are those of India', async () => {
    // Half an hour more or less would take a neighbour too
    events = [appointment('13:00', '14:00')];
    await SYNCS.job();
    expect(db.rows('slot_events')).toEqual([]); // no block took it: it is not to come back with one
    await BLOCKS.weekly.on(); await BLOCKS.weekly.off();
    expect(await offered()).toEqual(less('13:00'));
    // The first and the last quarter of an hour of a day belong to it, also seen from the page
    for (const [from, to, hour] of [['00:00', '00:15', '00:00'], ['23:45', '23:59', '23:00']]) {
      load(); db.table('availability')[0].time_slots = ['00:00', '12:00', '23:00']; events = [appointment(from, to)];
      const page = await call(psychologist.getAvailability, { user, query: { date: DAY } });
      expect(page.body.data.availability[0]).toMatchObject({ time_slots: ['00:00', '12:00', '23:00'].filter((h) => h !== hour), external_events: 1 });
    }
  });

  test('over midnight: it counts on both days', async () => {
    const next = addDaysYmd(DAY, 1);
    load({ availability: [[DAY, ['22:00', '23:00']], [next, ['00:00', '01:00', '02:00']]].map(([date, time_slots]) => ({ id: uuid(`night ${date}`), psychologist_id: ASHA, date, time_slots, is_available: true, created_at: T0, updated_at: T0 })) });
    events = [appointment('23:00', '02:00', { end: { dateTime: `${next}T02:00:00+05:30` } })];
    const page = (await call(psychologist.getAvailability, { user, query: { start_date: DAY, end_date: next } })).body.data.availability;
    expect(page.map((d) => [d.time_slots, d.external_events])).toEqual([[['22:00'], 1], [['02:00'], 1]]);
  });

  test('gone from the calendar: the next save of the week opens its hour, as before', async () => {
    events = [appointment('13:00', '14:00')];
    await SYNCS.job(); events = [];
    await SYNCS.job();
    expect(stored()).toEqual(less('13:00'));
    await saveWeek();
    expect(stored()).toEqual(ALL);
  });

  test.each(['booked', 'rescheduled', 'confirmed'])('a %s session with its own event: its hour is kept, hidden, and never offered', async (status) => {
    load({ sessions: [session('11:00', status)] });
    events = [appointment('11:00', '11:50', { summary: 'Koott session' })];
    for (const way of Object.values(WAYS)) {
      await way();
      expect(await offered()).toEqual(less('11:00'));
      const page = await call(psychologist.getAvailability, { user, query: { date: DAY } });
      expect(page.body.data.availability[0].time_slots).not.toContain('11:00');
      expect(page.body.data.availability[0].booked_sessions).toBe(1);
    }
    await BLOCKS.weekly.on(); await BLOCKS.weekly.off();
    expect(stored()).toContain('11:00');
  });
});

describe('an appointment of several days', () => {
  const on = (n) => addDaysYmd(DAY, n);
  const HOURS = ['00:00', '05:00', '09:00', '16:00', '23:00'];
  const from = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const days = (list = from(-2, 7)) => load({ availability: list.map((n) => ({ id: uuid(`day ${n}`), psychologist_id: ASHA, date: on(n), time_slots: HOURS, is_available: true, created_at: T0, updated_at: T0 })) });
  const away = (start, end) => ({ id: 'away', status: 'confirmed', summary: 'Away', start, end });
  /** Days from DAY → the hours that are left; a day with all of them is not named. */
  const left = (rows) => Object.fromEntries(rows.map((d) => [Math.round((new Date(d.date) - new Date(DAY)) / 864e5), d.time_slots]).filter(([, hours]) => hours.length < HOURS.length));
  const none = (first, last) => Object.fromEntries(from(first, last).map((n) => [n, []]));
  // What an event that closes only its ends closed before this rule was written, a whole day from 05:30 to 05:30
  const ends = (last) => ({ 0: ['00:00'], [last]: ['09:00', '16:00', '23:00'] });
  const free = { transparency: 'transparent' };
  const answered = (responseStatus) => ({ attendees: [{ responseStatus: 'declined' }, { self: true, responseStatus }] });
  const timed = away({ dateTime: `${on(0)}T10:00:00+05:30` }, { dateTime: `${on(3)}T16:00:00+05:30` });
  const EVENTS = [
    ['free, whole days', { ...away({ date: on(0) }, { date: on(5) }), ...free }, none(0, 4)],
    ['free, two whole days', { ...away({ date: on(0) }, { date: on(2) }), ...free }, none(0, 1)],
    ['free, one whole day', { ...away({ date: on(0) }, { date: on(1) }), ...free }, none(0, 0)],
    ['free, with times', { ...timed, ...free }, { 0: ['00:00', '05:00', '09:00'], 3: ['16:00', '23:00'] }],
    ['declined, whole days', { ...away({ date: on(0) }, { date: on(5) }), ...answered('declined') }, ends(5)],
    ['declined, with times', { ...timed, ...answered('declined') }, { 0: ['00:00', '05:00', '09:00'], 3: ['16:00', '23:00'] }],
    ['accepted, whole days', { ...away({ date: on(0) }, { date: on(5) }), ...answered('accepted') }, none(0, 4)],
    ['not answered yet, whole days', { ...away({ date: on(0) }, { date: on(5) }), ...answered('needsAction') }, none(0, 4)],
    ['marked busy, whole days', { ...away({ date: on(0) }, { date: on(5) }), transparency: 'opaque' }, none(0, 4)],
    ['whole days', away({ date: on(0) }, { date: on(4) }), none(0, 3)],
    ['"Family holiday", whole days', { ...away({ date: on(0) }, { date: on(5) }), summary: 'Family holiday' }, none(0, 4)],
    ['"Family holiday", marked free', { ...away({ date: on(0) }, { date: on(5) }), summary: 'Family holiday', ...free }, none(0, 4)],
    ['a public holiday, one whole day', { ...away({ date: on(0) }, { date: on(1) }), summary: 'Republic Day (Public Holiday)' }, {}],
    ['a festival, some hours', { ...away({ dateTime: `${on(0)}T09:00:00+05:30` }, { dateTime: `${on(0)}T17:00:00+05:30` }), summary: 'Temple festival' }, {}],
    ['one whole day', away({ date: on(0) }, { date: on(1) }), none(0, 0)],
    ["a friend's birthday", { ...away({ date: on(0) }, { date: on(1) }), summary: 'Asha', eventType: 'birthday' }, {}],
    ['working from home, one day', { ...away({ date: on(0) }, { date: on(1) }), summary: 'Home', eventType: 'workingLocation' }, {}],
    ['working from home, a whole week, marked free', { ...away({ date: on(0) }, { date: on(7) }), summary: 'Home', ...free, eventType: 'workingLocation' }, {}],
    ['at the office, some hours', { ...timed, summary: 'Office', eventType: 'workingLocation' }, {}],
    ['out of office', { ...away({ dateTime: `${on(0)}T00:00:00+05:30` }, { dateTime: `${on(3)}T00:00:00+05:30` }), eventType: 'outOfOffice' }, none(0, 2)],
    ['an ordinary one of Google', { ...away({ date: on(0) }, { date: on(2) }), eventType: 'default' }, none(0, 1)],
    ['of a kind nobody here knows', { ...away({ date: on(0) }, { date: on(2) }), eventType: 'made-up' }, none(0, 1)],
    ['with times', away({ dateTime: `${on(0)}T10:00:00+05:30` }, { dateTime: `${on(3)}T16:00:00+05:30` }), { ...none(1, 2), 0: ['00:00', '05:00', '09:00'], 3: ['16:00', '23:00'] }],
    ['two days', away({ dateTime: `${on(0)}T10:00:00+05:30` }, { dateTime: `${on(1)}T16:00:00+05:30` }), { 0: ['00:00', '05:00', '09:00'], 1: ['16:00', '23:00'] }],
    ['until midnight', away({ dateTime: `${on(0)}T00:00:00+05:30` }, { dateTime: `${on(3)}T00:00:00+05:30` }), none(0, 2)],
    // 20:30 on the day before until 04:30, seen from India
    ['written in London', away({ dateTime: `${on(0)}T15:00:00Z`, timeZone: 'Europe/London' }, { dateTime: `${on(2)}T23:00:00Z`, timeZone: 'Europe/London' }), { ...none(1, 2), 0: ['00:00', '05:00', '09:00', '16:00'], 3: ['05:00', '09:00', '16:00', '23:00'] }],
    ['written in New York', away({ dateTime: `${on(0)}T20:00:00-05:00` }, { dateTime: `${on(3)}T09:00:00-05:00` }), { ...none(2, 2), 1: ['00:00', '05:00'], 3: ['23:00'] }],
    ['began long before, ends long after', away({ date: '2019-01-01' }, { date: '2039-01-01' }), none(-2, 7)],
    ['began before what is read', away({ dateTime: `${addDaysYmd(todayIst(), -30)}T10:00:00+05:30` }, { dateTime: `${on(1)}T06:00:00+05:30` }), { ...none(-2, 0), 1: ['09:00', '16:00', '23:00'] }],
  ];

  test.each(EVENTS.flatMap((e) => Object.keys(SYNCS).map((by) => [e[0], by, e[1], e[2]])))('%s, sync by the %s: every day it covers is closed', async (_what, by, event, want) => {
    days(); events = [event];
    // Shown closed before any sync, to the therapist and to staff
    const page = (await call(psychologist.getAvailability, { user, query: { start_date: on(-2), end_date: on(7) } })).body.data.availability;
    expect(left(page)).toEqual(want);
    expect(page.filter((d) => d.external_events).length).toBe(Object.keys(want).length);
    const seen = (await call(staff.getAvailability, { user: { id: uuid('admin'), role: 'admin' }, query: { psychologist_id: ASHA, start_date: on(-2), end_date: on(7) } })).body.data;
    expect(left(seen.map((d) => ({ date: d.date, time_slots: d.available_slots })))).toEqual(want);
    await SYNCS[by]();
    expect(left(db.rows('availability'))).toEqual(want);
    // Nothing opens inside it, whatever goes or is saved
    await BLOCKS.weekly.on(); await BLOCKS.weekly.off(); await saveWeek(weekOf('00:00', '24:00'));
    const offers = (await getBookableSlots(ASHA, on(-2), on(7))).flatMap((d) => d.slots.map((x) => `${d.date} ${x.time.slice(0, 5)}`));
    Object.entries(want).forEach(([n, hours]) => HOURS.filter((h) => !hours.includes(h)).forEach((h) => expect(offers).not.toContain(`${on(Number(n))} ${h}`)));
  });

  test.each(Object.keys(SYNCS))('a declined one beside a busy one, sync by the %s: each by its own rule', async (by) => {
    for (const order of [(x) => x, (x) => x.reverse()]) {
      days(); events = order([{ ...away({ date: on(-1) }, { date: on(7) }), ...answered('declined') }, { ...away({ date: on(1) }, { date: on(3) }), id: 'busy' }, { ...away({ date: on(4) }, { date: on(6) }), id: 'busy too' }]);
      const answer = await SYNCS[by]();
      expect(left(db.rows('availability'))).toEqual({ ...none(1, 2), ...none(4, 5), '-1': ['00:00'], 7: ['09:00', '16:00', '23:00'] }); // day 3 stays open
      expect((answer.body?.data || answer).blockedSlots.map((b) => b.date)).not.toContain(on(3)); // nor is it said to be closed
    }
  });

  test('events Google told of before the rule changed: read whole once more, then only what changed', async () => {
    const asked = [];
    const list = jest.spyOn(calendar.events, 'list').mockImplementation(async ({ syncToken }) => { asked.push(syncToken); return { data: { items: syncToken ? [] : events, nextSyncToken: 'next' } }; });
    const token = () => db.rows('psychologists')[0].google_calendar_credentials;
    for (const kept of [{ syncToken: 'of the old system' }, { syncToken: 'older rule', syncRules: 1 }]) {
      days(); events = [{ ...away({ date: on(0) }, { date: on(5) }), ...free }]; asked.length = 0;
      await require('../config/supabase').supabaseAdmin.from('psychologists').update({ google_calendar_credentials: { ...token(), ...kept } }).eq('id', ASHA);
      expect(token()).toMatchObject(kept);
      await SYNCS.job();
      expect(left(db.rows('availability'))).toEqual(none(0, 4));
      expect(token()).toMatchObject({ syncToken: 'next', syncRules: 2 });
      await SYNCS.job();
      expect(asked).toEqual([undefined, 'next']);
    }
    list.mockRestore();
  });

  test('a copy of a block that the therapist marked free: still that day in India', async () => {
    days(from(0, 1));
    await BLOCKS.date.on(); Object.assign(events[0], free);
    await SYNCS.job(); await BLOCKS.date.off();
    expect(left(db.rows('availability'))).toEqual({});
  });

  test('it is opened again as any other appointment: when it is gone and the week is saved', async () => {
    days(from(0, 4)); events = [away({ date: on(0) }, { date: on(4) })]; await SYNCS.job();
    events = []; await SYNCS.job();
    expect(left(db.rows('availability'))).toEqual(none(0, 3));
    await saveWeek();
    expect(db.rows('availability').find((d) => d.date === on(2)).time_slots.map(hourOf)).toEqual(ALL);
  });

  test.each(Object.keys(SYNCS))('a year of days, more than one address holds: sync by the %s', async (by) => {
    days(from(0, 450)); events = [away({ date: on(-1) }, { date: on(440) })];
    await SYNCS[by]();
    expect(left(db.rows('availability'))).toEqual(none(0, 439));
  });
});

describe('an item in the calendar without its times', () => {
  const broken1 = { id: 'odd', status: 'confirmed', summary: 'Odd' };

  test('the sync says that it failed, and the other events close their hours', async () => {
    for (const odd of [broken1, { ...broken1, start: { dateTime: `${DAY}T10:00:00+05:30` } }, { ...broken1, start: {}, end: {} }]) {
      for (const list of [[odd, appointment('13:00', '14:00')], [appointment('13:00', '14:00'), odd]]) {
        const items = jest.spyOn(calendar.events, 'list').mockImplementation(async () => ({ data: { items: list, nextSyncToken: 'next' } }));
        load();
        await expect(SYNCS.job()).rejects.toThrow('1 event(s) in the calendar have no start or end');
        expect(stored()).toEqual(less('13:00'));
        expect(db.rows('psychologists')[0].google_calendar_credentials.syncToken).toBeUndefined(); // the next sync reads it again
        load();
        const res = await SYNCS.staff();
        expect(res.statusCode).toBe(500);
        expect(res.body.message).toBe(`Failed to sync calendar: The Google Calendar has no start or end for "Odd" (${odd.start?.dateTime ? fmtIst(DAY) : 'no day given'}). Please correct or delete it there.`);
        expect(stored()).toEqual(less('13:00'));
        // The page hides what is known, and nothing opens
        load(); db.table('availability')[0].time_slots = ['13:00', '14:00'];
        const page = await call(psychologist.getAvailability, { user, query: { date: DAY } });
        expect(page.body.data.availability[0].time_slots).toEqual(['14:00']);
        const week = await saveWeek();
        expect([week.statusCode, week.body.code, week.body.message]).toEqual([503, 'CALENDAR_UNREADABLE', expect.stringMatching(/"Odd".*Nothing was saved/)]);
        // The title is the therapist's own: it is told, and never written into the log
        expect(JSON.stringify(['log', 'warn', 'error'].map((l) => console[l].mock.calls.map((c) => c.map((x) => x?.stack || x))))).not.toContain('Odd');
        items.mockRestore();
      }
    }
  });

  test('many of them, also without a title', async () => {
    const list = jest.spyOn(calendar.events, 'list').mockImplementation(async () => ({ data: { items: [{ id: 'a', status: 'confirmed', end: { date: DAY } }, ...['B', 'C', 'D', 'E'].map((summary) => ({ id: summary, status: 'confirmed', summary }))] } }));
    expect((await SYNCS.staff()).body.message).toContain(`for an event without a title (${fmtIst(DAY)}), "B" (no day given), "C" (no day given) and 2 more.`);
    list.mockRestore();
  });

  test('also when the sync token was refused and all is read again', async () => {
    const real = google.syncCalendarEvents;
    jest.spyOn(google, 'syncCalendarEvents').mockResolvedValueOnce({ success: false, error: 'Sync token is no longer valid', externalEvents: [] }).mockImplementation((...args) => real.apply(google, args));
    events = [appointment('13:00', '14:00')];
    const list = jest.spyOn(calendar.events, 'list').mockImplementation(async () => ({ data: { items: [...events, broken1] } }));
    await expect(SYNCS.job()).rejects.toThrow('1 event(s)');
    expect(stored()).toEqual(less('13:00'));
    list.mockRestore(); google.syncCalendarEvents.mockRestore();
  });

  test('a deleted event may come without them: no fault', async () => {
    const list = jest.spyOn(calendar.events, 'list').mockImplementation(async () => ({ data: { items: [{ id: 'gone', status: 'cancelled' }, appointment('13:00', '14:00')] } }));
    expect(await SYNCS.job()).toMatchObject({ totalExternalEvents: 1, errors: [] });
    expect(stored()).toEqual(less('13:00'));
    list.mockRestore();
  });

  test.each(Object.keys(SYNCS))('Google cannot be read at all: the sync by the %s does not say that it worked', async (by) => {
    broken = Object.assign(new Error('Backend Error'), { code: 500 });
    const said = by === 'job' ? await SYNCS.job().catch((e) => e.message) : (await SYNCS.staff()).body.message;
    expect(said).toContain('Backend Error');
    expect(stored()).toEqual(ALL);
  });
});

describe('the calendar cannot be read', () => {
  const FAULTS = [
    ['Google answers 500', Object.assign(new Error('Backend Error'), { code: 500 }), 'failed'],
    ['the network is down', new Error('getaddrinfo ENOTFOUND'), 'failed'],
    ['the connection was taken back', new Error('invalid_grant'), 'disconnected'],
    ['the token has run out and none is there to renew it', new Error('No refresh token is set.'), 'disconnected'],
    ['the calendar is gone', Object.assign(new Error('Not Found'), { code: 404 }), 'disconnected'],
    ['the calendar was not allowed', Object.assign(new Error('Request had insufficient authentication scopes.'), { code: 403, errors: [{ reason: 'insufficientPermissions' }] }), 'disconnected'],
    ['the same, as text and in the answer only', Object.assign(new Error('Forbidden'), { code: '403', response: { status: 403 } }), 'disconnected'],
    ['too many questions', Object.assign(new Error('Too Many Requests'), { code: 429 }), 'failed'],
    ['too many questions, said with 403', Object.assign(new Error('Rate Limit Exceeded'), { code: 403, errors: [{ reason: 'rateLimitExceeded' }] }), 'failed'],
    ['the same, only in the answer', Object.assign(new Error('Forbidden'), { code: 403, response: { status: 403, data: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } } }), 'failed'],
    ['the quota of the day', Object.assign(new Error('Quota exceeded for quota metric'), { code: 403, errors: [{ reason: 'quotaExceeded' }] }), 'failed'],
    ['Google answers 503', Object.assign(new Error('Service Unavailable'), { code: 503 }), 'failed'],
    ['no answer', Object.assign(new Error('The operation was aborted'), { code: 'ETIMEDOUT' }), 'failed'],
  ];
  test.each(FAULTS)('%s: googleCalendarService says so', async (_what, fault, state) => {
    broken = fault;
    expect(await google.getBusyTimeSlots({ access_token: 'made-up' }, new Date(), new Date())).toEqual({ busySlots: [], nextSyncToken: null, failed: state, reason: fault.message });
    broken = null;
    expect((await google.getBusyTimeSlots({ access_token: 'made-up' }, new Date(), new Date())).failed).toBeUndefined();
  });

  test('just now: the page closes nothing, a block stays and can go later, a week that opens hours is not saved', async () => {
    events = [appointment('13:00', '14:00')];
    await SYNCS.job(); await BLOCKS.weekly.on();
    const before = JSON.stringify([db.rows('availability'), db.rows('psychologists'), db.rows('psychologist_recurring_blocks'), db.rows('slot_events')]);
    [, broken] = FAULTS[0];
    const list = { user, body: { date: DAY, time_slots: ['09:00'] } };
    for (const res of [await BLOCKS.weekly.off(), await saveWeek(weekOf('09:00', '18:00')), await BLOCKS.weekly.on(['10:00'])]) {
      expect([res.statusCode, res.body.code]).toEqual([503, 'CALENDAR_UNREADABLE']);
    }
    expect(JSON.stringify([db.rows('availability'), db.rows('psychologists'), db.rows('psychologist_recurring_blocks'), db.rows('slot_events')])).toBe(before);
    broken = null;
    expect((await BLOCKS.weekly.off()).statusCode).toBe(200);
    expect(stored()).toEqual(less('13:00'));
    [, broken] = FAULTS[0];
    expect((await call(psychologist.updateAvailability, list)).statusCode).toBe(503);
    expect(stored()).toEqual(less('13:00'));
  });

  test('a date block answers the same when it has hours to give back', async () => {
    await BLOCKS.date.on();
    db.table('psychologist_date_blocks')[0].created_at = '2025-12-01T00:00:00+00:00'; // the day was made later, without its hours
    db.table('availability')[0].time_slots = ['09:00'];
    [, broken] = FAULTS[0];
    expect((await BLOCKS.date.off()).statusCode).toBe(503);
    expect((await BLOCKS.date.on(['10:00'])).statusCode).toBe(503);
    expect(db.rows('psychologist_date_blocks')).toMatchObject([{ block_entire_day: true }]);
    // The connection is gone for good: that keeps nobody from working
    [, , [, broken]] = FAULTS;
    expect((await BLOCKS.date.off()).statusCode).toBe(200);
    expect(stored()).toEqual(ALL);
  });

  test('for good: blocks go and weeks are saved, and the answer says that nobody looked', async () => {
    const note = { calendar_synced: false, calendar_error: expect.stringMatching(/without a look into the Google Calendar.*connect it again/) };
    for (const fault of FAULTS.filter(([, , state]) => state === 'disconnected').map(([, e]) => e)) {
      load(); events = []; broken = null;
      await BLOCKS.weekly.on(); broken = fault;
      const off = await BLOCKS.weekly.off();
      expect([off.statusCode, off.body.data]).toEqual([200, note]);
      expect(stored()).toEqual(ALL);
      const saved = await saveWeek(weekOf('09:00', '18:00'));
      expect([saved.statusCode, saved.body.data]).toEqual([200, expect.objectContaining(note)]);
      const added = await call(psychologist.updateAvailability, { user, body: { date: DAY, add: ['20:00'] } });
      expect(added.body.data).toMatchObject(note);
      // No hour opened: nothing to say
      expect((await call(psychologist.updateAvailability, { user, body: { date: DAY, add: ['20:00'] } })).body.data).not.toHaveProperty('calendar_error');
      await BLOCKS.date.on(['10:00']);
      expect((await BLOCKS.date.off()).body.data).toBeNull();
      expect((await call(psychologist.updateAvailability, { user, body: { date: DAY, remove: ['20:00'] } })).body.data).not.toHaveProperty('calendar_error');
    }
    // A replaced block, and a date block with hours to give back
    load(); events = []; broken = null; await BLOCKS.weekly.on(['10:00']); [, broken] = FAULTS[2];
    expect((await BLOCKS.weekly.on(['11:00'])).body.data).toMatchObject(note);
    load({ availability: [{ id: uuid('day'), psychologist_id: ASHA, date: DAY, time_slots: ['09:00'], is_available: true, created_at: '2099-01-01T00:00:00+00:00', updated_at: T0 }] });
    await BLOCKS.date.on(); db.table('psychologist_date_blocks')[0].created_at = T0;
    expect((await BLOCKS.date.on(['10:00'])).body.data).toMatchObject(note);
    db.table('psychologist_date_blocks')[0].created_at = T0;
    expect((await BLOCKS.date.off()).body.data).toEqual(note);
    // The calendar can be read, or was never connected: no note
    load(); events = []; broken = null; await BLOCKS.weekly.on();
    expect((await BLOCKS.weekly.off()).body.data).toBeNull();
    expect((await saveWeek(weekOf('09:00', '18:00'))).body.data).not.toHaveProperty('calendar_error');
    load(); db.table('psychologists')[0].google_calendar_credentials = null; await BLOCKS.weekly.on();
    expect((await BLOCKS.weekly.off()).body.data).toBeNull();
  });

  test('a week that opens no hour is saved all the same', async () => {
    [, broken] = FAULTS[0];
    expect((await saveWeek(weekOf('09:00', '12:00'))).statusCode).toBe(503); // days without a row are to be made
    db.load({ ...Object.fromEntries(['psychologists', 'sessions', 'assessment_sessions', 'slot_events', 'psychologist_date_blocks', 'psychologist_recurring_blocks'].map((t) => [t, db.rows(t)])),
      availability: Array.from({ length: 40 }, (_, i) => ({ id: uuid(`d${i}`), psychologist_id: ASHA, date: addDaysYmd(todayIst(), i), time_slots: ALL, is_available: true, created_at: T0, updated_at: T0 })) });
    expect((await saveWeek(weekOf('09:00', '12:00'))).statusCode).toBe(200);
    expect(stored()).toEqual(ALL.slice(0, 3));
  });
});

describe('many days and a full calendar', () => {
  // Counted, not timed: working out an event's day is what held koott-b up, so it may not grow with the days
  let reads; let texts;
  const counted = (time) => ({ [Symbol.toPrimitive]: () => { reads += 1; return time.getTime(); } });
  const DAYS = Array.from({ length: 900 }, (_, i) => addDaysYmd(todayIst(), i));
  const many = () => {
    load({ availability: DAYS.map((date) => ({ id: uuid(`many ${date}`), psychologist_id: ASHA, date, time_slots: ALL, is_available: true, created_at: T0, updated_at: T0 })) });
    events = Array.from({ length: 300 }, (_, i) => ({ id: `e${i}`, status: 'confirmed', summary: 'Dentist', start: { dateTime: `${DAYS[i]}T13:00:00+05:30` }, end: { dateTime: `${DAYS[i]}T14:00:00+05:30` } }));
  };
  beforeEach(() => {
    [reads, texts] = [0, 0];
    const real = google.getBusyTimeSlots.bind(google);
    jest.spyOn(google, 'getBusyTimeSlots').mockImplementation(async (...args) => {
      const { busySlots, ...rest } = await real(...args);
      return { ...rest, busySlots: busySlots.map((e) => ({ ...e, start: counted(e.start), end: counted(e.end) })) };
    });
    ['toLocaleString', 'toLocaleDateString'].forEach((name) => { const own = Date.prototype[name]; jest.spyOn(Date.prototype, name).mockImplementation(function count(...args) { texts += 1; return own.apply(this, args); }); });
  });
  afterEach(() => { google.getBusyTimeSlots.mockRestore(); ['toLocaleString', 'toLocaleDateString'].forEach((name) => Date.prototype[name].mockRestore()); });
  const few = () => { expect(reads).toBeLessThanOrEqual(300 * 4); expect(texts).toBeLessThan(100); };

  test('the page of 1,000 days works out each event once, and a larger page is told', async () => {
    many();
    const res = await call(psychologist.getAvailability, { user, query: { limit: '5000' } });
    expect(res.body.data.availability).toHaveLength(900);
    expect(res.body.data.pagination).toMatchObject({ limit: 1000, total: 900, totalPages: 1 });
    expect(res.body.data.availability[3]).toMatchObject({ time_slots: less('13:00'), external_events: 1, google_calendar_blocked: 1 });
    expect(res.body.data.availability[400]).toMatchObject({ time_slots: ALL, external_events: 0 });
    few();
  });

  test.each(Object.keys(SYNCS))('a sync by the %s works out each event a few times, however many days it closes', async (by) => {
    many(); events = events.map((e, i) => ({ ...e, end: { dateTime: `${addDaysYmd(DAYS[i], 5)}T14:00:00+05:30` } }));
    await SYNCS[by]();
    expect(db.rows('availability').filter((d) => d.time_slots.length < ALL.length)).toHaveLength(305);
    expect(reads).toBeLessThanOrEqual(300 * 20);
  });

  test('staff save 365 days', async () => {
    many();
    const res = await call(staff.setBulkAvailability, { user: { id: uuid('admin'), role: 'admin' }, body: { psychologist_id: ASHA, availability_data: DAYS.slice(0, 365).map((date) => ({ date, time_slots: ['09:00'] })) } });
    expect(res.body.data.successful).toHaveLength(365);
    expect(stored()).toEqual(['09:00', '13:00']);
    few();
  });

  test('a block taken away, and a day saved', async () => {
    many();
    await BLOCKS.weekly.on(); [reads, texts] = [0, 0]; await BLOCKS.weekly.off(); few();
    expect(stored()).toEqual(less('13:00')); // it was in the day before, but an appointment is there
    [reads, texts] = [0, 0]; await call(psychologist.updateAvailability, { user, body: { date: DAY, time_slots: ['09:00'] } }); few();
  });
});
