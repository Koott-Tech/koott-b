/**
 * Story 10.1, requirement 9 (epic Decision 2026-12-11): GET /events/meet/status in
 * routes/meet.js awaits the calendar client. Before the fix calendar() (async) was not
 * awaited, so cal.calendarList was undefined and the route always answered
 * authenticated: false. Written before the fix: it failed until the fix landed.
 *
 * routes/meet.js stays unmounted in server.js (story Notes, Assumed): it is mounted on a test
 * app here. The Google client is mocked: no network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
const mockCalendarList = { get: jest.fn() };
jest.mock('../utils/googleOAuthClient', () => ({
  calendar: async () => ({ calendarList: mockCalendarList }),
}));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/meetEventHelper', () => stub());
jest.mock('../utils/meetLinkService', () => stub());

const request = require('supertest');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

test('working credentials: authenticated true, with the calendar id', async () => {
  mockCalendarList.get.mockResolvedValue({ data: { id: 'company@calendar.test', summary: 'Company', accessRole: 'owner' } });
  const app = journey.buildApp({ '/api': require('../routes/meet') });
  const res = await request(app).get('/api/events/meet/status');
  expect(res.body.authenticated).toBe(true);
  expect(res.body.calendar.id).toBe('company@calendar.test');
  expect(mockCalendarList.get).toHaveBeenCalledWith({ calendarId: 'primary' });
});
