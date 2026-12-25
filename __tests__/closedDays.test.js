/**
 * A day that a Google Calendar closes is written down (story 5.12, utils/closedDays.js), by both calendar
 * syncs, and nothing the event says leaves the memory. The real googleCalendarService runs here; only
 * Google's own client is replaced, so nobody contacts Google.
 */
process.env.JWT_SECRET ||= 'made-up';
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => require('./support/fakeSupabase.cjs').stubModule());

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./support/pagedDatabase.cjs');
const { uuid, THERAPIST, call } = require('./support/manyRows.cjs');
const { addDaysYmd, todayIst } = require('../utils/istDate');
const { SYNC_RULES, keptMark } = require('../utils/calendarSyncToken');
const { eventIdOf } = require('../utils/calendarEventId');
const google = require('../utils/googleCalendarService');
const sync = require('../services/calendarSyncService');
const staff = require('../controllers/availabilityController');

const ASHA = THERAPIST.Asha;
const HOURS = ['09:00', '10:00', '11:00', '16:00'];
const T0 = '2026-01-01T00:00:00+00:00';
const D = (n) => addDaysYmd(todayIst(), 5 + n);
const WEEKDAY = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const code = (id) => crypto.createHash('sha256').update(`${ASHA}:${id}`).digest('hex');
const SECRET = { summary: 'Scan at City Hospital', description: 'Scan, bring papers', location: 'City Hospital', attendees: [{ self: true, responseStatus: 'accepted' }, { email: 'guest@hospital.example.test', displayName: 'Hospital Guest' }] };
/** Whole days from D(a) to D(b), both closed. */
const days = (id, a, b, more = {}) => ({ id, status: 'confirmed', ...SECRET, start: { date: D(a) }, end: { date: D(b + 1) }, ...more });
const timed = (id, a, from, b, to, more = {}) => days(id, a, b, { start: { dateTime: `${D(a)}T${from}:00+05:30` }, end: { dateTime: `${D(b)}T${to}:00+05:30` }, ...more });
const day = (n, more = {}) => ({ id: uuid(`day ${n}`), psychologist_id: ASHA, date: D(n), time_slots: HOURS, is_available: true, created_at: T0, updated_at: T0, ...more });
const session = (n, time, more = {}) => ({ id: uuid(`session ${n} ${time}`), psychologist_id: ASHA, client_id: uuid('client'), status: 'booked', scheduled_date: D(n), scheduled_time: `${time}:00`, google_calendar_event_id: null, ...more });
const week = { days: Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start: '09:00', end: '12:00' }]])) };

let events; let said;
const READ = { access_token: 'made-up', refresh_token: 'made-up', syncToken: 'kept', syncRules: SYNC_RULES, closedDaysSince: '2026-01-01T00:00:00.000Z' };
const load = (more = {}, credentials = READ) => db.load({
  psychologists: [{ id: ASHA, first_name: 'Asha', last_name: 'Madeup', email: 'asha@example.test', working_hours: week, google_calendar_credentials: credentials }],
  availability: [0, 1, 2, 3, 4, 5, 6, 7].map((n) => day(n)),
  sessions: [], assessment_sessions: [], slot_events: [], psychologist_date_blocks: [], psychologist_recurring_blocks: [], calendar_closed_days: [], calendar_closed_notices: [], ...more,
});
const SYNCS = {
  job: () => sync.syncPsychologistCalendar(db.rows('psychologists')[0]),
  button: () => call(staff.syncGoogleCalendar, { body: { psychologist_id: ASHA, start_date: todayIst(), end_date: D(20) }, user: { id: uuid('admin'), role: 'admin' } }),
};
const closed = () => db.rows('calendar_closed_days').sort((a, b) => (a.closed_date < b.closed_date ? -1 : 1));
const short = () => closed().map((r) => [r.closed_date, r.first_day, r.last_day]);
const stored = (n) => db.rows('availability').find((d) => d.date === D(n)).time_slots;
const each = Object.keys(SYNCS);

beforeAll(() => { said = []; ['log', 'info', 'warn', 'error', 'debug'].forEach((l) => jest.spyOn(console, l).mockImplementation((...a) => { said.push(a.map((x) => (x instanceof Error ? x.stack : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); })); });
afterAll(() => { jest.restoreAllMocks(); delete process.env.LIVE_JOBS; });
beforeEach(() => {
  process.env.LIVE_JOBS = 'on';
  events = []; said.length = 0;
  google.calendar = { events: { list: async () => ({ data: { items: events, nextSyncToken: 'next' } }) } };
  load();
});
afterEach(() => { // criterion 6, after every test: no word of an event in the database, in a request or in the log
  const everywhere = JSON.stringify([db.requests.map((r) => [r.payload, r.filters]), ['psychologists', 'availability', 'slot_events', 'calendar_closed_days', 'calendar_closed_notices'].map(db.rows), said]);
  expect(everywhere).not.toMatch(/scan|hospital|bring papers/i);
  expect(said.join('\n')).not.toMatch(/Asha|Madeup|asha@/);
});

const FIRST = { access_token: 'made-up', refresh_token: 'made-up' }; const OTHER = { access_token: 'another', refresh_token: 'another', connected_at: '2026-02-02T00:00:00.000Z' };
test.each([['removed', null, {}], ['connected anew', OTHER, {}], ['removed (its time known)', null, { connected_at: T0 }], ['connected anew (its time known)', OTHER, { connected_at: T0 }]])('the login is %s while the sync runs: it stays so', async (_, login, more) => {
  load({}, { ...FIRST, ...more });
  google.calendar = { events: { list: async () => { db.rows('psychologists'); db.interrupt(1, async () => { await require('../config/supabase').supabaseAdmin.from('psychologists').update({ google_calendar_credentials: login }).eq('id', ASHA); }); return { data: { items: [], nextSyncToken: 'next' } }; } } };
  await sync.syncPsychologistCalendar(db.rows('psychologists')[0]);
  expect(db.rows('psychologists')[0].google_calendar_credentials).toEqual(login);
  expect(JSON.stringify(db.requests.map((r) => r.filters))).not.toContain('made-up'); // a filter stands in the request's address
});

test.each([['', {}], [' with its time', { connected_at: T0 }]])('the login is as it was%s: the token is kept', async (_, more) => {
  load({}, { ...FIRST, ...more });
  await sync.syncPsychologistCalendar(db.rows('psychologists')[0]);
  expect(db.rows('psychologists')[0].google_calendar_credentials).toMatchObject({ ...FIRST, ...more, syncToken: 'next' });
});

describe.each(each)('by the %s', (by) => {
  const run = SYNCS[by];

  test('one event over five days: five rows, with its days and nothing it says', async () => {
    events = [days('away', 0, 4)];
    await run();
    expect(stored(2)).toEqual([]);
    expect(closed().map(({ id, created_at, closed_at, ...row }) => row)).toEqual([0, 1, 2, 3, 4].map((n) => ({
      psychologist_id: ASHA, closed_date: D(n), event_code: code('away'), several: false, repeats: false, first_day: D(0), last_day: D(4), ends_on: D(4), quiet: false,
    })));
  });

  test('an event that leaves an hour open on every day: nothing', async () => {
    events = [timed('part', 0, '09:00', 0, '16:00'), timed('part2', 1, '10:00', 1, '18:00')];
    await run();
    expect([stored(0), stored(1), closed()]).toEqual([['16:00'], ['09:00'], []]);
  });

  test('read again with a new title: nothing new; longer: all its days say so; shorter: too, and no new day', async () => {
    events = [days('away', 0, 4)];
    await run(); await run();
    events = [days('away', 0, 4, { summary: 'Another scan' })];
    const before = closed();
    await run();
    expect(closed()).toEqual(before);
    events = [days('away', 0, 6)];
    await run();
    expect(short()).toEqual([0, 1, 2, 3, 4, 5, 6].map((n) => [D(n), D(0), D(6)]));
    events = [days('away', 0, 2)];
    await run();
    expect(short()).toEqual([0, 1, 2, 3, 4, 5, 6].map((n) => [D(n), D(0), D(2)]));
  });

  test('longer than the days Koott has: the last day moves without a new row', async () => {
    events = [days('away', 0, 7)];
    await run();
    events = [days('away', 0, 400)];
    await run();
    expect(short()).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((n) => [D(n), D(0), D(400)]));
  });

  test('closed, blocked or off in Koott, and a day full of sessions with a short event: nothing', async () => {
    load({
      availability: [day(0, { is_available: false }), day(1), day(2, { time_slots: [] }), day(4)],
      psychologist_date_blocks: [{ id: uuid('block'), psychologist_id: ASHA, date: D(1), block_entire_day: true, created_at: T0 }],
      sessions: HOURS.map((h) => session(4, h)),
    });
    events = [days('away', 0, 3), timed('short', 4, '11:00', 4, '12:00')];
    await run();
    expect([stored(0), stored(1), stored(4)]).toEqual([[], [], ['09:00', '10:00', '16:00']]); // the event did take hours
    expect(closed()).toEqual([]);
  });

  test('only blocked hours are left over: the day counts', async () => {
    load({ psychologist_recurring_blocks: [{ id: uuid('block'), psychologist_id: ASHA, day_of_week: WEEKDAY(D(0)), block_entire_day: false, time_slots: ['16:00'], created_at: T0 }] });
    events = [timed('most', 0, '09:00', 0, '12:00')];
    await run();
    expect([stored(0), short()]).toEqual([['16:00'], [[D(0), D(0), D(0)]]]);
  });

  test('an event that repeats: one code for the series, each time its own days', async () => {
    events = [0, 7].map((n) => days(`fridays_${n}`, n, n, { recurringEventId: 'fridays' }));
    await run();
    expect(closed().map((r) => [r.closed_date, r.event_code, r.repeats, r.first_day, r.last_day])).toEqual([0, 7].map((n) => [D(n), code('fridays'), true, D(n), D(n)]));
    expect(code('fridays')).toMatch(/^[0-9a-f]{64}$/);
  });

  test('several events together: only when nothing is booked', async () => {
    const pair = (n) => [timed(`a${n}`, n, '09:00', n, '11:00'), timed(`b${n}`, n, '11:00', n, '17:00')];
    load({ sessions: [session(1, '10:00')] });
    events = [...pair(0), ...pair(1)];
    await run();
    const both = crypto.createHash('sha256').update([code('a0'), code('b0')].sort().join(',')).digest('hex');
    expect(closed().map((r) => [r.closed_date, r.event_code, r.several, r.repeats, r.first_day, r.last_day])).toEqual([[D(0), both, true, false, D(0), D(0)]]);
  });

  test('one event over a day with sessions, also when no hour was open: it counts; the longest event is named', async () => {
    load({ sessions: [session(0, '10:00'), ...HOURS.map((h) => session(1, h))] });
    events = [days('one', 0, 0), days('long', 0, 1)];
    await run();
    expect(closed().map((r) => [r.closed_date, r.event_code, r.several])).toEqual([[D(0), code('long'), false], [D(1), code('long'), false]]);
  });

  test('the entry of a session is no event of the therapist, booked or cancelled', async () => {
    const own = session(0, '16:00');
    load({
      availability: [day(0, { time_slots: ['16:00'] }), day(1, { time_slots: ['16:00'] }), day(2, { time_slots: ['16:00'] })],
      sessions: [own, session(1, '16:00', { status: 'cancelled', google_calendar_event_id: 'older, oldentry' })],
    });
    events = [timed(eventIdOf(own), 0, '16:00', 0, '16:50'), timed('oldentry', 1, '16:00', 1, '16:50'), timed('mine', 2, '16:00', 2, '16:50')];
    await run();
    expect(short()).toEqual([[D(2), D(2), D(2)]]);
  });

  test('a first and last day that it only begins or ends on: named when they were closed too', async () => {
    events = [timed('trip', 0, '14:00', 3, '10:00')]; // leaves hours on both
    await run();
    expect(short()).toEqual([1, 2].map((n) => [D(n), D(1), D(2)]));
    load();
    events = [timed('trip', 0, '08:00', 3, '18:00')]; // takes all hours of both
    await run();
    await run(); // and read again it stays so
    expect(short()).toEqual([0, 1, 2, 3].map((n) => [D(n), D(0), D(3)]));
  });

  test('a declined invitation closes its ends only: no days between are named', async () => {
    events = [timed('no', 0, '08:00', 3, '18:00', { attendees: [{ self: true, responseStatus: 'declined' }] })];
    await run();
    expect([stored(1), short()]).toEqual([HOURS, [[D(0), D(0), D(0)], [D(3), D(3), D(3)]]]);
  });

  test('read for the first time, or never yet with live jobs on: quiet', async () => {
    events = [days('away', 0, 1)];
    load({}, { access_token: 'made-up' });
    await run();
    expect(closed().map((r) => r.quiet)).toEqual([true, true]);
    load({}, { ...READ, closedDaysSince: undefined }); process.env.LIVE_JOBS = 'off';
    await run();
    expect(closed().map((r) => r.quiet)).toEqual([true, true]);
  });

  test('closed by the old system already: written down at the first reading, when a session is on it and one event covers the usual hours', async () => {
    const seed = {
      availability: [0, 1, 2, 4].map((n) => day(n, { time_slots: [] })).concat(day(3, { time_slots: [], is_available: false })),
      sessions: [session(0, '10:00'), session(2, '10:00'), session(3, '10:00'), session(4, '10:00', { status: 'cancelled' })],
    };
    events = [days('away', 0, 1), timed('short', 2, '10:00', 2, '11:00'), days('off', 3, 4)];
    load(seed, { access_token: 'made-up' });
    await run();
    expect(closed().map((r) => [r.closed_date, r.event_code, r.quiet, r.last_day])).toEqual([[D(0), code('away'), true, D(1)]]);
    load(seed);
    await run();
    expect(closed()).toEqual([]); // later readings do not look back
    // A usual day off: only an event of the whole day
    const off = { days: Object.fromEntries(Object.keys(week.days).map((d) => [d, []])) };
    load({ ...seed, sessions: [session(0, '10:00'), session(2, '10:00')] }, { access_token: 'made-up' });
    db.table('psychologists')[0].working_hours = off;
    await run();
    expect(short()).toEqual([[D(0), D(0), D(1)]]);
  });

  test('the rows cannot be saved or read: the hours are closed, the sync answers as before', async () => {
    events = [days('away', 0, 4)];
    const answer = (r) => JSON.stringify(by === 'job' ? { ...r, syncedAt: null } : [r.statusCode, { ...r.body, data: { ...r.body.data, syncedAt: null } }]);
    const good = answer(await run());
    for (const broken of [{ table: 'calendar_closed_days', op: 'upsert' }, { table: 'calendar_closed_days', on: 'every' }, { table: 'assessment_sessions', on: 'every' }]) {
      load(); said.length = 0;
      db.fail(broken);
      expect(answer(await run())).toBe(good);
      expect([stored(0), stored(4), closed()]).toEqual([[], [], []]);
      expect(said.join('\n')).toMatch(/could not be recorded/);
      if (by === 'job') expect(db.rows('psychologists')[0].google_calendar_credentials.syncToken).toBe('next');
    }
  });

  test('an event without its times: its name reaches the person who asked, never the log', async () => {
    events = [days('away', 0, 0), { id: 'untimed', status: 'confirmed', ...SECRET }];
    const answer = await run().catch((error) => error);
    if (by === 'button') expect(answer.body.error || answer.body.message).toContain('Scan at City Hospital');
    else expect(String(answer.message)).not.toMatch(/scan/i);
    expect(short()).toEqual([[D(0), D(0), D(0)]]);
  });
});

describe('the mark that a calendar was read here (criterion 8)', () => {
  const NEW = { access_token: 'made-up', refresh_token: 'made-up' };
  const kept = () => db.rows('psychologists')[0].google_calendar_credentials;
  const google_ = (more) => { google.calendar = { events: { list: async () => ({ data: { items: events, ...more } }) } }; };
  const quiet = () => closed().map((r) => [r.closed_date, r.quiet]);

  test.each([
    ['Google gives no token', () => google_({})],
    ['an event without times stays in the calendar', () => { events = [{ id: 'untimed', status: 'confirmed', ...SECRET }]; }],
  ])('%s: the first reading is quiet, the next is not, and the hours go each time', async (_, make) => {
    load({}, NEW);
    make();
    events = [...events, days('old', 0, 0)];
    await SYNCS.job().catch(() => {});
    expect(kept()).toEqual({ ...NEW, closedDaysSince: expect.any(String) }); // and no token, as before
    events = [...events, days('new', 2, 2)];
    await SYNCS.job().catch(() => {});
    expect([stored(0), stored(2)]).toEqual([[], []]);
    expect(quiet()).toEqual([[D(0), true], [D(2), false]]);
  });

  test('nothing of an empty calendar: marked all the same', async () => {
    load({}, NEW);
    google_({});
    await SYNCS.job();
    expect(kept().closedDaysSince).toEqual(expect.any(String));
  });

  test('live jobs off, or read by the button: no mark, so all stays quiet; once marked, both record aloud', async () => {
    process.env.LIVE_JOBS = 'off';
    load({}, NEW);
    events = [days('a', 0, 0)];
    await SYNCS.job();
    expect(kept()).toMatchObject({ syncToken: 'next' });
    expect(kept().closedDaysSince).toBeUndefined();
    process.env.LIVE_JOBS = 'on';
    events = [days('b', 1, 1)];
    await SYNCS.button();
    expect(kept().closedDaysSince).toBeUndefined();
    events = [days('c', 2, 2)];
    await SYNCS.job(); // the first one of the live job, with a token kept from before the opening
    process.env.LIVE_JOBS = 'off';
    events = [days('d', 3, 3)];
    await SYNCS.button();
    expect(quiet()).toEqual([[D(0), true], [D(1), true], [D(2), true], [D(3), false]]);
  });

  test('not marked when an hour could not be closed, the days not be written down, or Google not be read', async () => {
    const tries = [
      () => db.fail({ table: 'availability', op: 'update', on: 'every' }),
      () => db.fail({ table: 'calendar_closed_days', op: 'upsert' }),
      () => { google.calendar = { events: { list: async () => { throw Object.assign(new Error('Backend Error'), { code: 503 }); } } }; },
    ];
    for (const broken of tries) {
      load({}, NEW);
      events = [days('a', 0, 0)];
      broken();
      await SYNCS.job().catch(() => {});
      expect(kept().closedDaysSince).toBeUndefined();
    }
  });

  test('later syncs keep it, also when Google\'s token has run out', async () => {
    const since = { ...READ, closedDaysSince: '2026-01-01T00:00:00.000Z' };
    load({}, since);
    await SYNCS.job();
    expect(kept()).toMatchObject({ syncToken: 'next', closedDaysSince: since.closedDaysSince });
    expect(keptMark(kept())).toEqual({ closedDaysSince: since.closedDaysSince });
    expect(keptMark(NEW)).toEqual({});
  });

  test('all code that saves new Google tokens takes it along; connecting again does not', () => {
    const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const saves = ['controllers/clientController.js', 'controllers/sessionController.js'].flatMap((f) => read(f).split('google_calendar_credentials: {').slice(1));
    expect(saves).toHaveLength(3);
    saves.forEach((text) => expect(text.trimStart()).toMatch(/^\.\.\.keptMark\(psychologistDetails\.google_calendar_credentials\),/));
    expect(read('routes/googleCalendar.js')).not.toMatch(/keptMark|closedDaysSince/);
  });
});

test('opened and closed again by the same event: closed anew; read again without that: as it was', async () => {
  const old = '2026-01-01T00:00:00.000Z';
  events = [days('away', 0, 1)];
  await SYNCS.job();
  db.table('calendar_closed_days').forEach((r) => Object.assign(r, { closed_at: old, quiet: true }));
  await SYNCS.job();
  expect(closed().map((r) => [r.closed_at, r.quiet])).toEqual([[old, true], [old, true]]);
  Object.assign(db.table('availability').find((d) => d.date === D(1)), { time_slots: ['10:00'] });
  await SYNCS.job();
  expect(stored(1)).toEqual([]);
  expect(closed().map((r) => [r.closed_at === old, r.quiet])).toEqual([[true, true], [false, false]]);
});

test('the event\'s last day is known also while it leaves an hour open', async () => {
  events = [timed('trip', 0, '08:00', 3, '10:00')];
  await SYNCS.job();
  expect(closed().map((r) => [r.last_day, r.ends_on])).toEqual([0, 1, 2].map(() => [D(2), D(3)]));
  events = [timed('trip', 0, '08:00', 4, '10:00')];
  await SYNCS.job();
  expect(closed().map((r) => [r.last_day, r.ends_on])).toEqual([0, 1, 2, 3].map(() => [D(3), D(4)]));
});

test('Google is asked whether an event repeats', async () => {
  let asked;
  google.calendar = { events: { list: async (params) => { asked = params.fields; return { data: { items: [days('a', 0, 0), days('b_1', 1, 1, { recurringEventId: 'b' })] } }; } } };
  const { busySlots } = await google.getBusyTimeSlots(READ, new Date(), new Date());
  expect(asked).toMatch(/[(,]recurringEventId[,)]/);
  expect(busySlots.map((s) => [s.repeats, s.seriesId])).toEqual([[false, null], [true, 'b']]);
});
