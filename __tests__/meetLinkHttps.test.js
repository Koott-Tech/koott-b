/**
 * Story 10.2, requirement 10 (koott-b side; SF-13): a pasted meeting link is saved only when
 * it is an https: URL. The one manual meet_link save is the admin's record-only booking
 * (controllers/adminController.createRecordOnlyBooking, POST /api/admin/bookings/record-only).
 * javascript:, http:, data: (and anything that is not an absolute https URL) get 400 with
 * code MEET_LINK_NOT_HTTPS before anything is written; an https link is saved as before.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/emailService', () => stub());

const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();

const { createRecordOnlyBooking } = require('../controllers/adminController');
const { isHttpsUrl } = require('../utils/helpers');

const body = (meet_link) => ({
  client_id: journey.IDS.client,
  psychologist_id: journey.IDS.therapist,
  scheduled_date: '2027-01-15',
  scheduled_time: '10:00',
  amount: 1500,
  payment_method: 'upi',
  ...(meet_link === undefined ? {} : { meet_link }),
});

async function call(reqBody) {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    set() { return this; },
    setHeader() {},
  };
  await createRecordOnlyBooking({ body: reqBody, user: { id: journey.IDS.ops, role: 'admin' }, headers: {}, params: {}, query: {} }, res);
  return res;
}

beforeEach(() => {
  fake.reset(journey.seedPeople());
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('the record-only booking saves only an https: meeting link', () => {
  test.each([
    ['javascript:alert(1)'],
    ['JavaScript:alert(document.cookie)'],
    ['http://meet.google.com/abc-defg-hij'],
    ['data:text/html,<script>alert(1)</script>'],
    ['//meet.google.com/abc-defg-hij'],
    ['meet.google.com/abc-defg-hij'],
    ['https://'],
    [{ href: 'https://meet.google.com/x' }],
  ])('%p: 400 MEET_LINK_NOT_HTTPS, nothing written', async (link) => {
    const res = await call(body(link));
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'MEET_LINK_NOT_HTTPS', message: 'The meeting link must be an https:// address.' });
    expect(fake.rows('payments')).toHaveLength(0);
    expect(fake.rows('sessions')).toHaveLength(0);
  });

  test('an https: link passes the check and is saved on the session', async () => {
    const res = await call(body('  https://meet.google.com/abc-defg-hij  '));
    expect(res.body && res.body.code).not.toBe('MEET_LINK_NOT_HTTPS');
    const [session] = fake.rows('sessions');
    expect(session).toMatchObject({ google_meet_link: 'https://meet.google.com/abc-defg-hij' });
  });

  test('no link (or an empty one) is allowed, as before', async () => {
    for (const link of [undefined, '', '   ', null]) {
      fake.reset(journey.seedPeople());
      const res = await call(body(link));
      expect(res.body && res.body.code).not.toBe('MEET_LINK_NOT_HTTPS');
    }
  });

  test('isHttpsUrl: absolute https URLs with a host only', () => {
    expect(isHttpsUrl('https://meet.google.com/x')).toBe(true);
    expect(isHttpsUrl('HTTPS://zoom.us/j/1')).toBe(true);
    ['http://x.test', 'javascript:alert(1)', 'data:,x', 'ftp://x.test', '/relative', '', null, undefined, 42].forEach((v) => {
      expect(isHttpsUrl(v)).toBe(false);
    });
  });
});
