/** Story 5.3, criterion 10: "before now" is India's time, whatever the server's clock zone is. */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const fake = require('./support/fakeSupabase.cjs');
const { startsInPast } = require('../utils/pastStart');
const { rescheduleAssessmentSession } = require('../controllers/assessmentBookingController');

afterEach(() => jest.useRealTimers());

it.each([
  ['2026-12-23', '10:29:00', true], ['2026-12-23', '10:31:00', false],
  ['2026-12-23', '09:00', true], ['2026-12-23', '15:59', false],
  ['2026-12-22', '23:59:00', true], ['2026-12-24', '00:00:00', false],
])('at 10:30 in India (05:00 UTC), %s %s is past: %s', (scheduled_date, scheduled_time, past) => {
  jest.useFakeTimers({ now: new Date('2026-12-23T05:00:00Z') });
  expect(startsInPast({ scheduled_date, scheduled_time })).toBe(past);
});

it('just after midnight in India, yesterday evening is past though it is still yesterday in UTC', () => {
  jest.useFakeTimers({ now: new Date('2026-12-22T18:35:00Z') });
  expect(startsInPast({ scheduled_date: '2026-12-22', scheduled_time: '23:00:00' })).toBe(true);
  expect(startsInPast({ scheduled_date: '2026-12-23', scheduled_time: '00:10:00' })).toBe(false);
});

it('without a date or time it is not past', () => {
  expect([startsInPast(null), startsInPast({ scheduled_date: '2020-01-01', scheduled_time: null })]).toEqual([false, false]);
});

it('a client cannot move their assessment session into the past', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-23T05:00:00Z') });
  fake.reset({ clients: [{ id: 'c1', user_id: 'u1' }], assessment_sessions: [{ id: 'a1', client_id: 'c1', psychologist_id: 't1', status: 'booked', scheduled_date: '2026-12-28', scheduled_time: '10:00:00' }] });
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await rescheduleAssessmentSession({ user: { id: 'u1', role: 'client' }, params: { assessmentSessionId: 'a1' }, body: { new_date: '2026-12-23', new_time: '09:00' } }, res);
  expect([res.code, res.body.message]).toEqual([400, 'New session date and time must be in the future']);
  expect(fake.rows('assessment_sessions')[0].scheduled_date).toBe('2026-12-28');
});
