/**
 * What koott-b asks Google with a sync token. Google's documentation (events.list, "syncToken"): orderBy,
 * timeMin and timeMax may not go with it, the answer is 400. Without this every later sync of a calendar
 * whose token was kept would fail, and new appointments in it would close no hours.
 * Google is never called: events.list is replaced.
 */
const service = require('../utils/googleCalendarService');

const CREDS = { access_token: 'mock-at', refresh_token: 'mock-rt' };
const [FROM, TO] = [new Date('2026-12-12T00:00:00Z'), new Date('2027-01-02T00:00:00Z')];
const NOT_WITH_A_TOKEN = ['iCalUID', 'orderBy', 'privateExtendedProperty', 'q', 'sharedExtendedProperty', 'timeMin', 'timeMax', 'updatedMin'];
const EVENT = { id: 'e1', status: 'confirmed', eventType: 'default', start: { dateTime: '2026-12-14T10:00:00+05:30' }, end: { dateTime: '2026-12-14T11:00:00+05:30' } };
let calls;
const google = (answer) => { calls = []; service.calendar = { events: { list: async (params) => { calls.push(params); return answer(params); } } }; };
const refuse = (code) => { throw Object.assign(new Error('Google says no'), { code }); };
const all = { data: { items: [EVENT], nextSyncToken: 'new' } };

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

test('with a sync token nothing goes along that Google refuses', async () => {
  google((params) => (NOT_WITH_A_TOKEN.some((k) => k in params) || params.showDeleted === false ? refuse(400) : all));
  const result = await service.getCalendarEvents(CREDS, 'primary', FROM, TO, 'kept');
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ syncToken: 'kept', singleEvents: true, showDeleted: true });
  expect(result).toEqual({ events: [EVENT], nextSyncToken: 'new' });
});

test('the first read asks as before', async () => {
  google(() => all);
  await service.getCalendarEvents(CREDS, 'primary', FROM, TO);
  expect(calls[0]).toMatchObject({ orderBy: 'startTime', singleEvents: true, showDeleted: false, timeMin: FROM.toISOString(), timeMax: TO.toISOString() });
  expect(calls[0]).not.toHaveProperty('syncToken');
});

test.each([400, 410, '400'])('a refused sync token (%s): the calendar is read whole, once', async (code) => {
  google((params) => (params.syncToken ? refuse(code) : all));
  const result = await service.getCalendarEvents(CREDS, 'primary', FROM, TO, 'kept');
  expect(calls.map((c) => c.syncToken)).toEqual(['kept', undefined]);
  expect(result.events).toEqual([EVENT]);
});

test.each([400, 410])('without a token %s is an error, and Google is not asked for ever', async (code) => {
  google(() => refuse(code));
  await expect(service.getCalendarEvents(CREDS, 'primary', FROM, TO)).rejects.toThrow('Google says no');
  expect(calls).toHaveLength(1);
});
