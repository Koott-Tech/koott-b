/**
 * Story 10.1, requirement 10 (epic Decision 2026-12-11): an admin sees a therapist's external
 * Google Calendar events. Before the fix getPsychologistCalendarEvents called .filter on the
 * { events, nextSyncToken } object googleCalendarService.getCalendarEvents returns, threw
 * inside its try, and showed no external event. Written before the fix: it failed until the
 * fix landed.
 *
 * Supabase is the in-memory fake; the Google Calendar service is mocked (no network).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockGetCalendarEvents = jest.fn();
jest.mock('../utils/googleCalendarService', () => ({ getCalendarEvents: (...a) => mockGetCalendarEvents(...a) }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();

const THERAPIST = '0e2e0000-0000-4000-8000-0000000000aa';

const mockRes = () => {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

test('one external event is listed with source external; a Koott-created event is left out', async () => {
  fake.reset({
    psychologists: [{ id: THERAPIST, first_name: 'Test', last_name: 'Therapist', email: 'therapist@e2e.test', google_calendar_credentials: { access_token: 'fake-access', refresh_token: 'fake-refresh' } }],
    sessions: [],
  });
  mockGetCalendarEvents.mockResolvedValue({
    events: [
      { id: 'ext-1', summary: 'Dentist', start: { dateTime: '2026-12-14T10:00:00+05:30' }, end: { dateTime: '2026-12-14T11:00:00+05:30' } },
      { id: 'koott-1', summary: 'Koott session', start: { dateTime: '2026-12-14T12:00:00+05:30' }, end: { dateTime: '2026-12-14T13:00:00+05:30' }, extendedProperties: { private: { koottEvent: 'true' } } },
    ],
    nextSyncToken: 'next-sync-token',
  });
  const { getPsychologistCalendarEvents } = require('../controllers/adminController');
  const res = mockRes();
  await getPsychologistCalendarEvents({ params: { psychologistId: THERAPIST }, query: { startDate: '2026-12-14', endDate: '2026-12-20' }, user: { id: 'admin', role: 'admin' } }, res);
  expect(res.statusCode).toBe(200);
  const external = res.body.data.events.filter((e) => e.source === 'external');
  expect(external.map((e) => e.id)).toEqual(['ext-1']);
  expect(external[0].summary).toBe('Dentist');
});
