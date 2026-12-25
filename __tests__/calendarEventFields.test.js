/**
 * Story 13.4c, requirement 9 (production fix 5637cd9): the calendar sync asks Google only for
 * the event fields koott-b reads (`fields` on events.list), not the whole event resource
 * (reminders, organizer, recurrence...). Of the attendees only `self` and `responseStatus`: did the
 * therapist decline? Their names, addresses and comments are clients' and are never asked for (story 5.6). What the sync and the busy-time answers
 * are built from is unchanged: the busy slots from a full event and from the same event
 * trimmed to those fields are deep-equal.
 *
 * Google is never called: events.list is replaced by a mock that returns mock events.
 */
const service = require('../utils/googleCalendarService');

const FULL_EVENT = {
  kind: 'calendar#event',
  etag: '"mock-etag"',
  id: 'mock-event-1',
  status: 'confirmed',
  htmlLink: 'https://calendar.example.invalid/event?eid=mock',
  created: '2026-12-01T10:00:00.000Z',
  updated: '2026-12-02T10:00:00.000Z',
  summary: 'Mock busy block',
  description: 'mock description',
  location: 'Mock room',
  creator: { email: 'creator@example.invalid', self: true },
  organizer: { email: 'organizer@example.invalid', self: true },
  start: { dateTime: '2026-12-12T10:00:00+05:30', timeZone: 'Asia/Kolkata' },
  end: { dateTime: '2026-12-12T11:00:00+05:30', timeZone: 'Asia/Kolkata' },
  iCalUID: 'mock@google.com',
  sequence: 0,
  attendees: [{ email: 'a@example.invalid', responseStatus: 'accepted' }, { email: 'b@example.invalid', responseStatus: 'needsAction' }],
  hangoutLink: 'https://meet.example.invalid/mock',
  conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.example.invalid/mock' }], conferenceId: 'mock' },
  extendedProperties: { private: { koottEvent: 'true' }, shared: { x: 'y' } },
  source: { title: 'Koott', url: 'https://example.invalid' },
  reminders: { useDefault: true },
  eventType: 'default',
};
const ALL_DAY = { id: 'mock-event-2', status: 'cancelled', summary: 'Holiday', start: { date: '2026-12-25' }, end: { date: '2026-12-26' }, attendees: [] };

/** What Google sends for `fields` = the list koott-b asks for (the parts the code reads). */
function trimmed(e) {
  const out = {};
  ['id', 'status', 'summary', 'description', 'location', 'start', 'end', 'updated', 'hangoutLink', 'conferenceData'].forEach((k) => {
    if (e[k] !== undefined) out[k] = e[k];
  });
  if (e.creator) out.creator = { email: e.creator.email };
  if (e.extendedProperties && e.extendedProperties.private) out.extendedProperties = { private: e.extendedProperties.private };
  if (e.source) out.source = { title: e.source.title };
  if (e.transparency) out.transparency = e.transparency;
  if (e.eventType) out.eventType = e.eventType;
  if (e.attendees) out.attendees = e.attendees.map(({ self, responseStatus }) => ({ ...(self && { self }), responseStatus }));
  return out;
}

const CREDS = { access_token: 'mock-at', refresh_token: 'mock-rt', scope: 'calendar' };
const TIME_MIN = new Date('2026-12-12T00:00:00Z');
const TIME_MAX = new Date('2026-12-19T00:00:00Z');

let calls;
function answerWith(items) {
  calls = [];
  service.calendar = { events: { list: async (params) => { calls.push(params); return { data: { items, nextSyncToken: 'mock-sync' } }; } } };
}

/** What of the attendees a fields list asks for that koott-b may not have. */
function askedOfPeople(fields) {
  const rest = fields.replace('attendees(self,responseStatus)', '').replace('creator/email', '');
  return rest.match(/attendees|email|displayName|comment|organizer|\*/g) || [];
}

describe('calendar sync asks Google for the fields it reads', () => {
  test('events.list carries a fields list: sync tokens and the event parts read, nobody\'s name or address', async () => {
    answerWith([FULL_EVENT]);
    await service.getBusyTimeSlots(CREDS, TIME_MIN, TIME_MAX);
    expect(calls).toHaveLength(1);
    const { fields } = calls[0];
    expect(fields).toBe(
      'nextSyncToken,nextPageToken,items(id,status,summary,description,location,start,end,updated,hangoutLink,conferenceData,creator/email,extendedProperties/private,source/title,transparency,attendees(self,responseStatus),eventType,recurringEventId)',
    );
    expect(fields).not.toMatch(/reminders|organizer|recurrence/);
    expect(askedOfPeople(fields)).toEqual([]);
  });

  test.each(['attendees', 'attendees/email', 'attendees(self,responseStatus,email)', 'attendees(self,responseStatus,displayName)', 'attendees(self,responseStatus,comment)', 'attendees(self,responseStatus),attendees/displayName', 'attendees/*'])('more of them would be noticed: %s', (more) => {
    expect(askedOfPeople(`items(id,creator/email,${more})`)).not.toEqual([]);
  });

  test('a busy slot carries nothing of an attendee', async () => {
    answerWith([{ ...FULL_EVENT, attendees: [{ self: true, responseStatus: 'declined', email: 'a@example.invalid', displayName: 'Made-up Name', comment: 'made-up comment' }] }]);
    const { busySlots } = await service.getBusyTimeSlots(CREDS, TIME_MIN, TIME_MAX);
    expect(busySlots[0].onlyEnds).toBe(true);
    expect(JSON.stringify(busySlots)).not.toMatch(/attendees|a@example|Made-up Name|made-up comment/);
  });

  test('the incremental (sync token) call carries it too', async () => {
    answerWith([]);
    await service.getBusyTimeSlots(CREDS, TIME_MIN, TIME_MAX, 'primary', 'mock-token');
    expect(calls[0].syncToken).toBe('mock-token');
    expect(calls[0].fields).toMatch(/^nextSyncToken,/);
  });

  test('busy slots from the trimmed events are deep-equal to those from the full events', async () => {
    answerWith([FULL_EVENT, ALL_DAY]);
    const full = await service.getBusyTimeSlots(CREDS, TIME_MIN, TIME_MAX);
    answerWith([trimmed(FULL_EVENT), trimmed(ALL_DAY)]);
    const trim = await service.getBusyTimeSlots(CREDS, TIME_MIN, TIME_MAX);
    expect(trim).toEqual(full);
    expect(full.busySlots).toHaveLength(2);
  });

  test('getCalendarEvents returns the same events object either way', async () => {
    answerWith([trimmed(FULL_EVENT)]);
    const r = await service.getCalendarEvents(CREDS, 'primary', TIME_MIN, TIME_MAX);
    expect(r).toEqual({ events: [trimmed(FULL_EVENT)], nextSyncToken: 'mock-sync' });
  });
});
