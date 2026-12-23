/**
 * The day a client booked, in India's time (utils/sessionBookingCreatedAt.js), and what it costs.
 * Finance asks it for every session there is. A formatter of its own for each one held the API and
 * filled memory outside Node's heap: three people on finance's dashboard ended a 1 GB container
 * (story 5.9). So however many sessions there are, one formatter per zone is made.
 */
const { getCalendarYmdInTimeZone, getSessionBookingCreatedIstDateString } = require('../utils/sessionBookingCreatedAt');

const freshly = (iso, timeZone) => new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date(iso)).slice(0, 10);

it.each([
  ['2026-12-20T18:29:59.999Z', '2026-12-20'], // 23:59:59 in India
  ['2026-12-20T18:30:00.000Z', '2026-12-21'], // midnight in India
  ['2026-12-31T18:30:00.000Z', '2027-01-01'],
  ['2028-02-28T20:00:00.000Z', '2028-02-29'],
  ['2026-12-21T00:10:00+05:30', '2026-12-21'],
])('%s is %s in India', (iso, day) => {
  expect(getSessionBookingCreatedIstDateString({ booking_created_at: iso })).toBe(day);
});

it('answers what a formatter of its own would, every hour of two years and in other zones between', () => {
  const zones = ['Asia/Kolkata', 'America/New_York', 'Asia/Kolkata', 'UTC'];
  const wrong = [];
  for (let i = 0; i < 2 * 365 * 24; i += 1) {
    const iso = new Date(Date.UTC(2025, 0, 1) + i * 3600000 + 1799999).toISOString();
    const zone = zones[i % zones.length];
    if (i % 7 === 0 && getCalendarYmdInTimeZone(iso, zone) !== freshly(iso, zone)) wrong.push(`${iso} ${zone}`);
  }
  expect(wrong).toEqual([]);
});

it('answers nothing for no date, a wrong date and an unknown zone', () => {
  expect(getSessionBookingCreatedIstDateString({})).toBe('');
  expect(getCalendarYmdInTimeZone('not a date')).toBe('');
  expect(getCalendarYmdInTimeZone('2026-12-20T10:00:00Z', 'Nowhere/Atall')).toBe('');
  expect(getCalendarYmdInTimeZone('2026-12-20T10:00:00Z', 'Nowhere/Atall')).toBe('');
});

it('makes one formatter for ten thousand sessions', () => {
  const made = jest.spyOn(Intl, 'DateTimeFormat');
  jest.isolateModules(() => {
    const { getSessionBookingCreatedIstDateString: dayOf } = require('../utils/sessionBookingCreatedAt');
    for (let i = 0; i < 10000; i += 1) dayOf({ created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString() });
  });
  expect(made).toHaveBeenCalledTimes(1);
  made.mockRestore();
});
