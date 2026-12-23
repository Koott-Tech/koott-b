/**
 * The WhatsApp messages about an assessment (parallel AWS story 7.1): an assessment is planned and moved
 * through the same call, so each time told is named as a change. Without that, the second time would be
 * taken for the first one, and nobody would hear of it. Interakt is a socket on this machine.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/emailService', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../utils/meetLinkService', () => ({ generateSessionMeetLink: jest.fn(async () => ({ success: true, meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'e1' })) }));

const fake = require('./support/fakeSupabase.cjs');
const { interaktWire, INDIA, DUBAI } = require('./support/interaktWire.cjs');
const { finalizeAssessmentSessionBooking } = require('../services/assessmentSessionService');

let wire;
beforeAll(async () => { wire = await interaktWire(); });
afterAll(() => wire.close());
beforeEach(() => ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {})));
afterEach(() => jest.restoreAllMocks());

test('planned, planned again the same, moved and moved back: three times two messages', async () => {
  process.env.INTERAKT_API_KEY = 'made-up-key';
  fake.reset({
    clients: [{ id: 'c1', first_name: 'Meera', last_name: 'Test', phone_number: DUBAI }],
    psychologists: [{ id: 't1', first_name: 'Anil', last_name: 'Test', phone: INDIA }],
    assessment_sessions: [{ id: 'as1', client_id: 'c1', psychologist_id: 't1', scheduled_date: '2027-01-12', scheduled_time: '16:00:00' }],
  });
  const sent = [];
  for (const day of ['12', '12', '13', '12']) {
    fake.table('assessment_sessions')[0].scheduled_date = `2027-01-${day}`;
    await finalizeAssessmentSessionBooking('as1');
    sent.push(wire.requests.length);
  }
  expect(sent).toEqual([2, 2, 4, 6]);
  expect(fake.rows('whatsapp_messages').map((l) => [l.subject, l.recipient, l.starts_at.slice(0, 10)])).toEqual(['12', '13', '12'].flatMap((d) => ['client', 'therapist'].map((who) => ['assessment:as1', who, `2027-01-${d}`])));
});
