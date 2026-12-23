/**
 * Story 3.13, requirement 5 (R3; F2): GET /api/public/psychologists/order items gain
 * `availability: { today, tomorrow, thisWeek }` from the 21-day slot snapshot
 * (utils/therapistListing.js): true when the therapist has a bookable start on that IST day
 * (today, tomorrow) or within the 7 IST days starting today (thisWeek). A therapist whose slots
 * could not be read has all three false; `id`, `nextAvailableAt`, `slotsOnDay` and the order
 * are unchanged.
 *
 * The IST day edges are pinned with the clock at 23:50 IST and at 00:10 IST (where the UTC day
 * is still the previous one). `npm run test:zones` runs this file under TZ=UTC and
 * TZ=Asia/Kolkata (12.3's rule). In-memory Supabase; the slots are a mocked getBookableSlots.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/sessionSlots', () => ({ getBookableSlots: jest.fn() }));

const fake = require('./support/fakeSupabase.cjs');
const { getBookableSlots } = require('../utils/sessionSlots');
const listing = require('../utils/therapistListing');

const id = (n) => `03130500-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T = { todayOnly: id(1), tomorrowOnly: id(2), sixthDay: id(3), seventhDay: id(4), broken: id(5), none: id(6), yesterdayOnly: id(7) };

// 23:50 IST on 13 Dec 2026 (18:20 UTC, same UTC day) and 00:10 IST on 14 Dec 2026 (18:40 UTC on
// the 13th: a server reading the UTC day would still say the 13th).
const MOMENTS = {
  '23:50 IST': { at: '2026-12-13T18:20:00Z', today: '2026-12-13' },
  '00:10 IST': { at: '2026-12-13T18:40:00Z', today: '2026-12-14' },
};

const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const day = (date, n = 1) => ({
  date,
  slots: Array.from({ length: n }, (_, i) => ({ time: `2${i}:00:00`, displayTime: 'x', startsAt: `${date}T${String(14 + i).padStart(2, '0')}:30:00.000Z` })),
});

/** Free IST days per therapist, relative to IST `today`. */
function slotsFor(today) {
  return {
    [T.todayOnly]: [day(today, 2)],
    [T.tomorrowOnly]: [day(addDays(today, 1))],
    [T.sixthDay]: [day(addDays(today, 6))], // the 7th IST day counting today: this week
    [T.seventhDay]: [day(addDays(today, 7))], // the 8th: not this week
    [T.none]: [],
    [T.yesterdayOnly]: [day(addDays(today, -1))], // a stale day must never count
  };
}

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

beforeEach(() => {
  listing.invalidateListingCache();
  fake.reset({
    psychologists: Object.entries(T).map(([name, pid], i) => ({
      id: pid, first_name: name, last_name: 'Test', designation: 'Psychologist', display_order: i, is_active: true, shown_on_site: true, email: `${name}@therapists.koott.invalid`,
    })),
    cms: [],
  });
});

function useSlots(today) {
  const table = slotsFor(today);
  getBookableSlots.mockReset();
  getBookableSlots.mockImplementation(async (pid) => {
    if (pid === T.broken) throw new Error('calendar unreachable');
    return table[pid] || [];
  });
}

describe.each(Object.entries(MOMENTS))(`availability windows at %s (TZ=${ZONE})`, (label, m) => {
  beforeEach(() => {
    jest.setSystemTime(new Date(m.at));
    useSlots(m.today);
  });

  test.each([['default'], ['booking']])('list=%s: today, tomorrow and the 7 IST days starting today', async (list) => {
    const result = await listing.listingOrder(list);
    // The snapshot is read from IST today, whatever the server's zone.
    expect(getBookableSlots.mock.calls[0][1]).toBe(m.today);
    const by = Object.fromEntries(result.order.map((o) => [o.id, o]));
    expect(by[T.todayOnly].availability).toEqual({ today: true, tomorrow: false, thisWeek: true });
    expect(by[T.tomorrowOnly].availability).toEqual({ today: false, tomorrow: true, thisWeek: true });
    expect(by[T.sixthDay].availability).toEqual({ today: false, tomorrow: false, thisWeek: true });
    expect(by[T.seventhDay].availability).toEqual({ today: false, tomorrow: false, thisWeek: false });
    expect(by[T.none].availability).toEqual({ today: false, tomorrow: false, thisWeek: false });
    expect(by[T.yesterdayOnly].availability).toEqual({ today: false, tomorrow: false, thisWeek: false });
    // Slots that could not be read: all three false, the therapist still listed.
    expect(by[T.broken]).toEqual({ id: T.broken, nextAvailableAt: null, slotsOnDay: null, availability: { today: false, tomorrow: false, thisWeek: false } });
  });

  test('every item keeps id, nextAvailableAt and slotsOnDay; the order is unchanged', async () => {
    const result = await listing.listingOrder('default');
    expect(Object.keys(result).sort()).toEqual(['list', 'order', 'patternApplied']);
    result.order.forEach((o) => expect(Object.keys(o).sort()).toEqual(['availability', 'id', 'nextAvailableAt', 'slotsOnDay']));
    const first = result.order.find((o) => o.id === T.todayOnly);
    expect(first).toMatchObject({ nextAvailableAt: `${m.today}T14:30:00.000Z`, slotsOnDay: 2 });
    // Soonest availability first, as before: the stale "yesterday" one sorts by its startsAt.
    expect(result.order.map((o) => o.id)).toEqual([T.yesterdayOnly, T.todayOnly, T.tomorrowOnly, T.sixthDay, T.seventhDay, T.broken, T.none]);
  });
});

test('a snapshot taken just before IST midnight is judged against the new IST day once it turns', async () => {
  jest.setSystemTime(new Date('2026-12-13T18:29:30Z')); // 23:59:30 IST, 13 Dec
  useSlots('2026-12-13');
  const before = await listing.listingOrder('default');
  expect(before.order.find((o) => o.id === T.todayOnly).availability.today).toBe(true);
  expect(before.order.find((o) => o.id === T.tomorrowOnly).availability.tomorrow).toBe(true);

  jest.setSystemTime(new Date('2026-12-13T18:30:30Z')); // 00:00:30 IST, 14 Dec: the cached snapshot is reused
  const after = await listing.listingOrder('default');
  expect(getBookableSlots).toHaveBeenCalledTimes(Object.keys(T).length); // no new slot read
  expect(after.order.find((o) => o.id === T.todayOnly).availability).toEqual({ today: false, tomorrow: false, thisWeek: false });
  expect(after.order.find((o) => o.id === T.tomorrowOnly).availability).toEqual({ today: true, tomorrow: false, thisWeek: true });
  expect(after.order.find((o) => o.id === T.seventhDay).availability.thisWeek).toBe(true); // now the 7th day
});

test('availabilityWindows: empty or missing days are all false', () => {
  const none = { today: false, tomorrow: false, thisWeek: false };
  expect(listing.availabilityWindows(undefined, '2026-12-13')).toEqual(none);
  expect(listing.availabilityWindows(new Set(), '2026-12-13')).toEqual(none);
  expect(listing.availabilityWindows(['2026-12-19'], '2026-12-13')).toEqual({ today: false, tomorrow: false, thisWeek: true });
  expect(listing.availabilityWindows(['2026-12-20'], '2026-12-13')).toEqual(none);
  // Across a month end: 31 Dec today, 1 Jan tomorrow.
  expect(listing.availabilityWindows(['2027-01-01'], '2026-12-31')).toEqual({ today: false, tomorrow: true, thisWeek: true });
});
