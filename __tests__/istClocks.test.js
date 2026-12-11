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
      fake.reset({ sessions: [], commission_history: [], payouts: [], expenses: [], monthly_finance_dashboard: [] });
      await snapshot.runDaily();
      const [row] = fake.rows('monthly_finance_dashboard');
      expect({ year: row.year, month: row.month }).toEqual(m.prevMonth);
      const read = fake.log.find((q) => q.table === 'sessions' && q.op === 'select');
      const end = read.filters.find((f) => f.kind === 'lte');
      expect(end.val).toBe(m.prevMonthEnd);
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
