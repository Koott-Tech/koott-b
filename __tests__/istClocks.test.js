/**
 * Story 12.3, requirement 1 (epic Decision 2026-12-11): koott-b's clock reads answer in IST
 * whatever zone the server runs in. koott-b will run on AWS in UTC; a laptop runs in IST.
 *
 * Each case runs at 00:10 IST on the 1st of a month and at 23:50 IST on the last day, and
 * must give the same IST answer under TZ=UTC and TZ=Asia/Kolkata. `npm run test:zones` runs
 * this file under both zones (CI does too); plain `npm test` runs it in the machine's zone.
 *
 *   - utils/defaultAvailabilityService.js: setDefaultAvailability (IST today .. today + 21),
 *     addNextDayAvailability (IST today + 21), syncFutureAvailabilityForRecurringBlockDay
 *     (rows from IST today)
 *   - services/monthlyFinanceSnapshotService.js runDaily: the IST previous month, through its
 *     last day
 *   - the reschedule message's time (clientController formatTimeForNotification →
 *     utils/istDate.fmtIstTime): the session's IST wall time
 *   - utils/istDate.istParts (the calendar syncs' toIST): the IST day and minute of an instant
 *
 * These tests were written before the fix: under TZ=UTC every 00:10-IST case failed (the UTC
 * day was still the previous one), and the snapshot's last day failed under Asia/Kolkata.
 *
 * In-memory Supabase (support/fakeSupabase.cjs); the clock is Jest's fake Date. Mock data.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const fake = require('./support/fakeSupabase.cjs');

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PSY = id(1);

// The two moments, as instants (the zone the server runs in must not matter).
const MOMENTS = {
  '00:10 IST on 1 Jan 2027': { at: '2026-12-31T18:40:00Z', today: '2027-01-01', plus21: '2027-01-22', prevMonth: { year: 2026, month: 12 }, prevMonthEnd: '2026-12-31' },
  '23:50 IST on 31 Dec 2026': { at: '2026-12-31T18:20:00Z', today: '2026-12-31', plus21: '2027-01-21', prevMonth: { year: 2026, month: 11 }, prevMonthEnd: '2026-11-30' },
  '00:10 IST on 1 Mar 2027': { at: '2027-02-28T18:40:00Z', today: '2027-03-01', plus21: '2027-03-22', prevMonth: { year: 2027, month: 2 }, prevMonthEnd: '2027-02-28' },
};

beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const seedTherapist = (extra = {}) => fake.reset({
  psychologists: [{ id: PSY, designation: 'therapist', working_hours: null }],
  availability: [],
  psychologist_recurring_blocks: [],
  psychologist_date_blocks: [],
  ...extra,
});

describe(`IST clock reads (process zone: ${ZONE})`, () => {
  const availability = require('../utils/defaultAvailabilityService');
  const snapshot = require('../services/monthlyFinanceSnapshotService');

  describe.each(Object.entries(MOMENTS))('at %s', (_label, m) => {
    beforeEach(() => jest.setSystemTime(new Date(m.at)));

    test('setDefaultAvailability writes IST today through IST today + 21', async () => {
      seedTherapist();
      const res = await availability.setDefaultAvailability(PSY);
      expect(res.success).toBe(true);
      const dates = fake.rows('availability').map((r) => r.date).sort();
      expect(dates[0]).toBe(m.today);
      expect(dates[dates.length - 1]).toBe(m.plus21);
      expect(dates).toHaveLength(22);
      // The "already there" read covers the same window.
      const read = fake.log.find((q) => q.table === 'availability' && q.op === 'select' && q.select === 'date');
      expect(read.filters).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'gte', col: 'date', val: m.today }),
        expect.objectContaining({ kind: 'lte', col: 'date', val: m.plus21 }),
      ]));
    });

    test('addNextDayAvailability adds the IST date 21 days ahead', async () => {
      seedTherapist();
      const res = await availability.addNextDayAvailability();
      expect(res.success).toBe(true);
      expect(fake.rows('availability').map((r) => r.date)).toEqual([m.plus21]);
    });

    test('syncFutureAvailabilityForRecurringBlockDay reads rows from IST today', async () => {
      seedTherapist({ availability: [{ id: id(50), psychologist_id: PSY, date: m.plus21, time_slots: ['10:00'] }] });
      await availability.syncFutureAvailabilityForRecurringBlockDay(PSY, 1, { useDefaultSlots: false });
      const read = fake.log.find((q) => q.table === 'availability' && q.op === 'select' && q.select === 'id, date, time_slots');
      expect(read.filters).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'gte', col: 'date', val: m.today })]));
    });

    test('the monthly finance snapshot is taken for the IST previous month, through its last day', async () => {
      // One session booked and held on that last day, one on the first day after it, in India.
      const next = new Date(`${m.prevMonthEnd}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      const on = (n, day, price) => ({
        id: id(n), psychologist_id: PSY, client_id: id(100), session_type: 'individual', status: 'completed', price, scheduled_date: day, created_at: `${day}T00:05:00+05:30`,
      });
      seedTherapist({
        clients: [{ id: id(100), created_at: '2026-01-01T00:00:00Z' }], doctor_commissions: [], packages: [], commission_history: [], payments: [],
        sessions: [on(200, m.prevMonthEnd, 1000), on(201, next.toISOString().slice(0, 10), 7)],
      });
      await snapshot.runDaily();
      expect(fake.rows('monthly_finance_dashboard')).toEqual([expect.objectContaining({ ...m.prevMonth, total_sessions: 1, total_revenue: 1000 })]);
    });
  });
});

describe(`utils/istDate (process zone: ${ZONE})`, () => {
  const ist = require('../utils/istDate');

  test("a session's wall time prints as that IST time (the reschedule message)", () => {
    jest.setSystemTime(new Date('2026-12-31T18:40:00Z'));
    expect(ist.fmtIstTime('10:30')).toBe(new Date('2000-01-01T05:00:00Z').toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }));
    expect(ist.fmtIstTime('00:10:00')).toMatch(/^12:10\s?am$/i);
    expect(ist.fmtIstTime('23:50')).toMatch(/^11:50\s?pm$/i);
  });

  test('istParts gives the IST day and minute of an instant', () => {
    expect(ist.istParts('2026-12-31T18:40:00Z')).toMatchObject({ dateStr: '2027-01-01', hour: 0, minute: 10, minutesFromMidnight: 10 });
    expect(ist.istParts('2026-12-31T18:20:00Z')).toMatchObject({ dateStr: '2026-12-31', hour: 23, minute: 50, minutesFromMidnight: 1430 });
    expect(ist.istParts(null)).toBeNull();
    expect(ist.istParts('not a date')).toBeNull();
  });

  test('calendar helpers are pure arithmetic', () => {
    expect(ist.addDaysYmd('2026-12-31', 21)).toBe('2027-01-21');
    expect(ist.addDaysYmd('2028-02-28', 1)).toBe('2028-02-29');
    expect(ist.lastDayOfMonthYmd(2027, 2)).toBe('2027-02-28');
    expect(ist.lastDayOfMonthYmd(2028, 2)).toBe('2028-02-29');
    expect(ist.previousIstMonth(new Date('2026-12-31T18:40:00Z'))).toEqual({ year: 2026, month: 12 });
    expect(ist.istWallTime('2027-01-01', '00:10').toISOString()).toBe('2026-12-31T18:40:00.000Z');
  });
});

describe('no new "local midnight, then the UTC date" reads', () => {
  const fs = require('fs');
  const path = require('path');
  const ROOT = path.join(__dirname, '..');
  // setHours(0…) on a variable, then that variable's toISOString() date: the UTC day of
  // local midnight, which is the previous day on an IST server. Files still holding one are
  // listed with their count (none at story 12.3); a new one fails here.
  const ALLOWED = {};
  const PATTERN = /(\w+)\.setHours\(0[^;]*;[\s\S]{0,1500}?\b\1\.toISOString\(\)\.(?:split\(['"]T['"]\)\[0\]|slice\(0,\s*10\)|substring\(0,\s*10\))/g;

  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith('.js') ? [p] : [];
  });

  test('controllers, services, utils and jobs', () => {
    const found = {};
    ['controllers', 'services', 'utils', 'jobs'].forEach((d) => files(path.join(ROOT, d)).forEach((f) => {
      const n = (fs.readFileSync(f, 'utf8').match(PATTERN) || []).length;
      if (n) found[path.relative(ROOT, f)] = n;
    }));
    expect(found).toEqual(ALLOWED);
  });
});

// ── 12.3 "found in passing", fixed in E12 (user decision 2026-12-11: all remaining UTC/IST
// clock code). Both tests were written before the fix and failed on the code before it.
describe(`syncGoogleCalendar: an event's days are its IST days (process zone: ${ZONE})`, () => {
  const mockSync = jest.fn();
  let syncGoogleCalendar;
  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock('../utils/googleCalendarService', () => ({ syncCalendarEvents: (...a) => mockSync(...a) }));
      ({ syncGoogleCalendar } = require('../controllers/availabilityController'));
    });
  });
  const res = () => {
    const r = { statusCode: 200, body: null };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  };

  test('23:00–01:30 IST (one UTC day) closes the next IST day\'s early slots; 04:00–06:00 IST (two UTC days) closes only its own hours', async () => {
    fake.reset({
      psychologists: [{ id: PSY, first_name: 'Test', last_name: 'Therapist', google_calendar_credentials: { access_token: 'a' } }],
      availability: [
        { id: id(60), psychologist_id: PSY, date: '2027-01-04', time_slots: ['21:00', '22:00', '23:00'] },
        { id: id(61), psychologist_id: PSY, date: '2027-01-05', time_slots: ['00:00', '01:00', '02:00', '10:00'] },
        { id: id(62), psychologist_id: PSY, date: '2027-01-07', time_slots: ['04:00', '05:00', '06:00', '09:00', '18:00'] },
      ],
    });
    mockSync.mockResolvedValue({ success: true, syncedAt: 'now', externalEvents: [
      { title: 'Late', start: '2027-01-04T17:30:00Z', end: '2027-01-04T20:00:00Z' }, // 23:00 IST 4th – 01:30 IST 5th
      { title: 'Early', start: '2027-01-06T22:30:00Z', end: '2027-01-07T00:30:00Z' }, // 04:00–06:00 IST 7th
    ] });
    const r = res();
    await syncGoogleCalendar({ body: { psychologist_id: PSY, start_date: '2027-01-04', end_date: '2027-01-08' } }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.data.blockedSlots).toEqual([
      { date: '2027-01-04', time: '23:00', reason: 'Late' },
      { date: '2027-01-05', time: '00:00', reason: 'Late' },
      { date: '2027-01-05', time: '01:00', reason: 'Late' },
      { date: '2027-01-07', time: '04:00', reason: 'Early' },
      { date: '2027-01-07', time: '05:00', reason: 'Early' },
    ]);
    const slots = Object.fromEntries(fake.rows('availability').map((row) => [row.date, row.time_slots]));
    expect(slots).toEqual({
      '2027-01-04': ['21:00', '22:00'],
      '2027-01-05': ['02:00', '10:00'],
      '2027-01-07': ['06:00', '09:00', '18:00'],
    });
  });
});

describe(`getFreeAssessmentAvailabilityForReschedule: 30 days from IST today (process zone: ${ZONE})`, () => {
  const { getFreeAssessmentAvailabilityForReschedule } = require('./support/journeyApp.cjs')
    .requireWithoutBabel(require('path').join(__dirname, '..', 'controllers', 'clientController.js'), require);
  const USER = id(70);
  const CLIENT = id(71);
  const SESSION = id(72);

  test.each([
    ['01:30 IST on 11 Jan 2027 (UTC is still the 10th)', '2027-01-10T20:00:00Z'],
    ['23:50 IST on 11 Jan 2027', '2027-01-11T18:20:00Z'],
  ])('at %s the window is 11 Jan .. 10 Feb', async (_label, at) => {
    jest.setSystemTime(new Date(at));
    const slots = { morning: ['10:00'] };
    fake.reset({
      clients: [{ id: CLIENT, user_id: USER }],
      sessions: [{ id: SESSION, client_id: CLIENT, session_type: 'free_assessment', scheduled_date: '2027-01-12', scheduled_time: '10:00', status: 'booked' }],
      free_assessments: [],
      free_assessment_date_configs: ['2027-01-10', '2027-01-11', '2027-02-10', '2027-02-11'].map((date) => ({ date, time_slots: slots })),
    });
    const r = {
      statusCode: 200, body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    await getFreeAssessmentAvailabilityForReschedule({ params: { sessionId: SESSION }, user: { id: USER } }, r);
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.body.data.availability).sort()).toEqual(['2027-01-11', '2027-02-10']);
    expect(r.body.data.dateRange).toEqual({ start: '2027-01-11', end: '2027-02-10' });
    const read = fake.log.find((q) => q.table === 'free_assessment_date_configs' && q.op === 'select');
    expect(read.filters).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'gte', col: 'date', val: '2027-01-11' }),
      expect.objectContaining({ kind: 'lte', col: 'date', val: '2027-02-10' }),
    ]));
  });
});
