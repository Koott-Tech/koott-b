/**
 * Story 5.12, The words: letter by letter, for one day and several, over a month's and a year's end,
 * several events, one that repeats, and sessions that are still booked.
 */
jest.mock('../config/env', () => new Proxy(jest.requireActual('../config/env'), { get: (t, k) => (k === 'FRONTEND_URL' ? 'https://site.example.test/' : t[k]) }));
const { closedDayMessage, closedDaysTask } = require('../utils/closedDayWords');

const say = (over) => closedDayMessage({ firstName: 'Asha', kind: 'soon', firstDay: '2027-01-11', lastDay: '2027-01-15', ...over });
const at = (scheduled_date, scheduled_time) => ({ scheduled_date, scheduled_time });
const TUE = at('2027-01-12', '16:00:00');
const THU = at('2027-01-14', '11:00:00');
const FRI = at('2027-01-15', '12:30:00');
const HOW = `1. In Google Calendar, delete the event or move it to other days. Marking it as "free" is not enough.
2. Then open Availability in Koott and add your hours again. They do not come back by themselves.`;

describe('soon after the event', () => {
  it('several days', () => {
    expect(say()).toMatchObject({
      title: 'Koott closed 11 to 15 January for bookings',
      text: `Hi Asha,

An event in your Google Calendar covers these days, so clients cannot book you on Koott from Monday, 11 January to Friday, 15 January 2027.

If that is right, you don't need to do anything. Sessions that are already booked stay booked.

If you want to work on these days:
${HOW}`,
    });
  });

  it('one day', () => {
    expect(say({ lastDay: '2027-01-11' })).toMatchObject({
      title: 'Koott closed 11 January for bookings',
      text: `Hi Asha,

An event in your Google Calendar covers this day, so clients cannot book you on Koott on Monday, 11 January 2027.

If that is right, you don't need to do anything. Sessions that are already booked stay booked.

If you want to work on this day:
${HOW}`,
    });
  });

  it.each([
    ['2027-01-29', '2027-02-02', '29 January to 2 February', 'from Friday, 29 January to Tuesday, 2 February 2027.'],
    ['2026-12-30', '2027-01-02', '30 December 2026 to 2 January 2027', 'from Wednesday, 30 December 2026 to Saturday, 2 January 2027.'],
  ])('over the end of a month or a year: %s to %s', (firstDay, lastDay, title, days) => {
    const got = say({ firstDay, lastDay });
    expect(got.title).toBe(`Koott closed ${title} for bookings`);
    expect(got.text).toContain(`clients cannot book you on Koott ${days}`);
  });

  it('several events together', () => {
    const { text } = say({ lastDay: '2027-01-11', several: true });
    expect(text).toContain('An event or events in your Google Calendar cover this day, so clients');
    expect(text).toContain('1. In Google Calendar, delete the event or events, or move them to other days. Marking them as "free" is not enough.');
  });

  it('an event that repeats', () => {
    expect(say({ repeats: true }).text).toContain('\n\nThis event repeats. Koott closes these days each time. We write again only if a client is still booked on one of them.\n\n');
    expect(say().text).not.toContain('repeats');
  });

  it.each([
    [[TUE], 'This session is still booked: Tuesday, 12 January at 4:00 PM. It stays as it is unless you ask us to move it. To have it moved, write to care@koott.in with its day and time.'],
    [[THU, TUE], 'These sessions are still booked: Tuesday, 12 January at 4:00 PM and Thursday, 14 January at 11:00 AM. They stay as they are unless you ask us to move them. To have one moved, write to care@koott.in with its day and time.'],
    [[FRI, THU, TUE], 'These sessions are still booked: Tuesday, 12 January at 4:00 PM, Thursday, 14 January at 11:00 AM and Friday, 15 January at 12:30 PM. They stay as they are unless you ask us to move them. To have one moved, write to care@koott.in with its day and time.'],
  ])('sessions on these days (%#)', (sessions, words) => {
    const { text } = say({ sessions });
    expect(text).toContain(`you don't need to do anything. ${words}\n\n`);
    expect(text).not.toContain('stay booked');
  });
});

describe('the evening before', () => {
  it('one day', () => {
    expect(say({ kind: 'evening', lastDay: '2027-01-11' })).toMatchObject({
      title: 'You are closed on Koott tomorrow, Monday 11 January',
      text: `Hi Asha,

Tomorrow, Monday, 11 January, clients cannot book you on Koott, because of your Google Calendar.

If that is right, you don't need to do anything. Sessions that are already booked stay booked.

If you want to work on this day:
${HOW}`,
    });
  });

  it('the first of several, and into another year', () => {
    const { title, text } = say({ kind: 'evening' });
    expect(title).toBe('You are closed on Koott tomorrow, Monday 11 January');
    expect(text).toContain('because of your Google Calendar. You are closed until Friday, 15 January.\n\n');
    expect(text).toContain('If you want to work on these days:');
    expect(say({ kind: 'evening', firstDay: '2026-12-31', lastDay: '2027-01-02' }).text).toContain('You are closed until Saturday, 2 January 2027.');
  });

  it('several events', () => {
    expect(say({ kind: 'evening', lastDay: '2027-01-11', several: true }).text).toContain('delete the event or events, or move them to other days.');
  });
});

it('the email is the same text with a link to Availability, and a name cannot break it', () => {
  const { text, html, link } = say({ firstName: '<b>Asha</b>' });
  expect(link).toBe('https://site.example.test/psychologist/availability');
  expect(html).toContain(`href="${link}"`);
  expect(html).toContain('Hi &lt;b&gt;Asha&lt;/b&gt;,');
  expect(html).not.toContain('<b>');
  expect(text).not.toContain('http');
  expect(say({ firstName: null }).text).toMatch(/^Hi there,/);
});

it('the task for Operations', () => {
  expect(closedDaysTask({ name: 'Asha Test', days: [{ first: '2027-01-11', last: '2027-01-15' }], sessions: [THU, TUE] })).toEqual({
    title: '2 sessions are booked on closed days: Asha Test',
    details: `Google Calendar closed these days for Asha Test: Monday, 11 January to Friday, 15 January 2027.

Still booked:
- Tuesday, 12 January 2027 at 4:00 PM
- Thursday, 14 January 2027 at 11:00 AM

Ask the therapist whether these sessions should be moved.`,
  });
  expect(closedDaysTask({ name: 'Asha Test', days: [{ first: '2027-01-12', last: '2027-01-12' }], sessions: [TUE] })).toMatchObject({
    title: 'A session is booked on a closed day: Asha Test',
    details: expect.stringMatching(/^Google Calendar closed this day for Asha Test: Tuesday, 12 January 2027\./),
  });
});
