/**
 * Story 12.3, requirement 3 (port of production 288ec23): the daily crawler's Meet repair
 * (services/sessionMeetRepairService.regenerateSessionMeet, called by jobs/dailyCrawlerJob)
 *
 *   - returns the Meet link it wrote, and the crawler reads the row back, so a session it
 *     repaired is not reported as "Meet Link missing" the same morning
 *   - adopts the invite already on the therapist's calendar for this session (same start,
 *     the client's email among the guests, a Koott title) and stores its id, sending no
 *     second invite; a session with no such event gets a new one exactly as before
 *
 * Written before the port: the meetLink, adopt and crawler tests failed on the code before
 * it. Google is mocked (googleapis and meetLinkService); in-memory Supabase. Mock data.
 */
// Just after midnight in India, when the job runs: none of the day's sessions has started.
jest.useFakeTimers({ now: new Date('2026-12-11T18:35:00Z'), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'performance', 'hrtime'] });
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockList = jest.fn();
jest.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: class { setCredentials() {} } },
    calendar: () => ({ events: { list: (...a) => mockList(...a) } }),
  },
}));
const mockGenerate = jest.fn();
jest.mock('../utils/meetLinkService', () => ({ generateSessionMeetLink: (...a) => mockGenerate(...a) }));
const mockSendEmail = jest.fn(async () => ({ success: true }));
jest.mock('../utils/emailService', () => ({ sendEmail: (...a) => mockSendEmail(...a) }));

const fake = require('./support/fakeSupabase.cjs');
const { regenerateSessionMeet } = require('../services/sessionMeetRepairService');
const { runDailyCrawler } = require('../jobs/dailyCrawlerJob');
const { todayIst } = require('../utils/istDate');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SESSION = id(1);
const CLIENT = id(2);
const USER = id(3);
const PSY = id(4);
const CLIENT_EMAIL = 'client-meet@e2e.test';
const NEW_LINK = 'https://meet.google.com/new-link-abc';
const OLD_LINK = 'https://meet.google.com/old-link-xyz';

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => jest.restoreAllMocks());

function seed({ date = todayIst(), session = {} } = {}) {
  fake.reset({
    sessions: [{
      id: SESSION, client_id: CLIENT, psychologist_id: PSY, scheduled_date: date, scheduled_time: '10:00:00',
      status: 'booked', session_type: 'individual', package_id: null, google_meet_link: null, google_calendar_event_id: null,
      email_sent_at: '2026-12-01T00:00:00Z', whatsapp_sent_at: '2026-12-01T00:00:00Z', ...session,
    }],
    clients: [{ id: CLIENT, user_id: USER, first_name: 'Test', last_name: 'Client', phone_number: '+919999999999' }],
    users: [{ id: USER, email: CLIENT_EMAIL }],
    psychologists: [{ id: PSY, first_name: 'Test', last_name: 'Therapist', email: 'therapist-meet@e2e.test', google_calendar_credentials: { access_token: 'a', refresh_token: 'r', expiry_date: 1 } }],
  });
  return date;
}

const row = () => fake.rows('sessions').find((s) => s.id === SESSION);

/** The client's invite as Google lists it: same start, the client among the guests. */
const existingInvite = (date, over = {}) => ({
  id: 'evt-existing', status: 'confirmed', summary: 'Koott Session: Test Client with Test Therapist',
  start: { dateTime: `${date}T10:00:00+05:30` }, attendees: [{ email: CLIENT_EMAIL }], hangoutLink: OLD_LINK, ...over,
});

beforeEach(() => {
  mockList.mockReset();
  mockGenerate.mockReset();
  mockSendEmail.mockClear();
  mockList.mockResolvedValue({ data: { items: [] } });
  mockGenerate.mockResolvedValue({ eventId: 'evt-new', meetLink: NEW_LINK, calendarId: 'primary' });
  delete process.env.CRAWLER_ALERT_RECIPIENTS;
});

describe('regenerateSessionMeet', () => {
  test('no invite on the calendar: a new event, exactly as before, and its Meet link is returned', async () => {
    seed();
    const res = await regenerateSessionMeet(SESSION);
    expect(res).toMatchObject({ success: true, eventId: 'evt-new', meetLink: NEW_LINK });
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({ google_calendar_event_id: 'evt-new', google_meet_link: NEW_LINK, google_calendar_id: 'primary' });
  });

  test("the client's invite is still on the calendar: it is adopted, no second invite", async () => {
    const date = seed();
    mockList.mockResolvedValue({ data: { items: [existingInvite(date)] } });
    const res = await regenerateSessionMeet(SESSION);
    expect(res).toMatchObject({ success: true, eventId: 'evt-existing', meetLink: OLD_LINK, adopted: true });
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ google_calendar_event_id: 'evt-existing', google_meet_link: OLD_LINK, google_meet_join_url: OLD_LINK });
    // Searched around the session's IST start only.
    const [args] = mockList.mock.calls[0];
    expect(args).toMatchObject({ calendarId: 'primary', singleEvents: true });
    expect(Date.parse(args.timeMin)).toBe(Date.parse(`${date}T10:00:00+05:30`) - 60000);
  });

  test("another client's event at the same time, a cancelled one, or a non-Koott one is not adopted", async () => {
    const date = seed();
    mockList.mockResolvedValue({ data: { items: [
      existingInvite(date, { id: 'evt-other', attendees: [{ email: 'someone-else@e2e.test' }], summary: 'Koott Session: Other Person' }),
      existingInvite(date, { id: 'evt-cancelled', status: 'cancelled' }),
      existingInvite(date, { id: 'evt-personal', summary: 'Dentist' }),
      existingInvite(date, { id: 'evt-later', start: { dateTime: `${date}T11:00:00+05:30` } }),
    ] } });
    const res = await regenerateSessionMeet(SESSION);
    expect(res.eventId).toBe('evt-new');
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  test('a calendar that cannot be read falls back to creating the event, as before', async () => {
    seed();
    mockList.mockRejectedValue(new Error('invalid_grant'));
    const res = await regenerateSessionMeet(SESSION);
    expect(res).toMatchObject({ success: true, eventId: 'evt-new', meetLink: NEW_LINK });
  });

  test('a session that already has its event returns the stored Meet link', async () => {
    seed({ session: { google_calendar_event_id: 'evt-kept', google_meet_link: OLD_LINK } });
    const res = await regenerateSessionMeet(SESSION);
    expect(res).toEqual({ success: true, eventId: 'evt-kept', meetLink: OLD_LINK });
    expect(mockList).not.toHaveBeenCalled();
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

describe('the daily crawler', () => {
  test('a session it repaired is not reported as missing its Meet link', async () => {
    process.env.CRAWLER_ALERT_RECIPIENTS = 'ops@example.invalid';
    seed();
    await runDailyCrawler();
    expect(row()).toMatchObject({ google_calendar_event_id: 'evt-new', google_meet_link: NEW_LINK });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  test('a repair that leaves no Meet link is still reported', async () => {
    process.env.CRAWLER_ALERT_RECIPIENTS = 'ops@example.invalid';
    seed();
    mockGenerate.mockResolvedValue({ eventId: 'evt-new', meetLink: null, calendarId: 'primary' });
    await runDailyCrawler();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail.mock.calls[0][0].html).toMatch(/Meet Link/);
  });

  // Story 5.3, criterion 5: "never notified" only when it is so. Marks exist since 9 July 2026.
  it('a session notified before there were marks is not reported; the others are, with the reason that is true', async () => {
    const more = (n, over) => ({ ...fake.rows('sessions')[0], id: id(n), google_calendar_event_id: 'evt', google_meet_link: OLD_LINK, email_sent_at: null, whatsapp_sent_at: null, ...over });
    seed();
    const rows = [
      more(11, { notified_at: '2026-06-19T10:00:00Z', scheduled_time: '10:00:00' }),
      more(12, { notified_at: '2026-07-10T10:00:00Z', whatsapp_sent_at: '2026-07-10T10:00:00Z', scheduled_time: '11:00:00' }),
      more(13, { notified_at: null, scheduled_time: '12:00:00' }),
      more(14, { notified_at: '2026-07-10T10:00:00Z', email_error: 'mailbox full', whatsapp_sent_at: '2026-07-10T10:00:00Z', scheduled_time: '13:00:00' }),
      // Staff recorded it after its start: nobody was to be told. One told before its start is not such a one.
      more(16, { notified_at: '2027-01-01T00:00:00Z', scheduled_time: '09:00:00', google_calendar_event_id: null, google_meet_link: null }),
      more(15, { source: 'admin_manual', notified_at: null, google_calendar_event_id: null, google_meet_link: null }),
    ];
    fake.table('sessions').splice(0, 1, ...rows);
    process.env.CRAWLER_ALERT_RECIPIENTS = 'staff@e2e.test';
    try { await runDailyCrawler(); } finally { delete process.env.CRAWLER_ALERT_RECIPIENTS; }
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const [mail] = mockSendEmail.mock.calls[0];
    const text = [mail.subject, mail.html].join(' ');
    expect(text.match(/no email marker/g)).toHaveLength(1);
    expect(text.match(/email: never sent/g)).toHaveLength(1);
    expect(text.match(/whatsapp: never sent/g)).toHaveLength(1);
    expect(text).toContain('email: mailbox full');
    expect(text).toMatch(/Email not sent: <strong>3</);
    expect(text).toMatch(/WhatsApp not sent, or not known: <strong>1</);
    expect(text).toMatch(/3 email/);
    expect(text).toMatch(/1 whatsapp/);
    expect(mockGenerate).not.toHaveBeenCalled(); // no event for a record
  });
});
