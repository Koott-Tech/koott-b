/**
 * Story 12.1, requirement 4 (R12; production 9df1da3): a repeated manual booking creates
 * nothing twice.
 *
 * POST /api/admin/bookings/manual (adminController.createManualBooking) takes an optional
 * `request_key`, one per opened form (koott-f's ManualBookingForm, a new one after a success).
 * The key is claimed in manual_booking_requests (migration 0051, request_key unique) before any
 * payment or calendar work:
 *   - the same key again, in sequence or at the same time, creates no session, payment,
 *     calendar event or message and answers the first one's result (201, the same session,
 *     plus duplicate_submission: true);
 *   - a first attempt that fails releases its key, so the same form can try again;
 *   - no key behaves as today; a key that is not 8–128 letters, digits, '.', '_', ':' or '-'
 *     answers 400 REQUEST_KEY_INVALID; a database without 0051 books as today (no guard);
 *   - the exact-duplicate check (same client, therapist, date and time) now runs before the
 *     payment row and the calendar event (9df1da3), so a repeat with no key leaves nothing behind.
 *
 * Written first: on the code before the fix the sequential repeat answered 409, the concurrent
 * one made two sessions, and a no-key repeat created a payment and a calendar event before its 409.
 * No network: Supabase is in memory, Google is mocked.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
jest.mock('../utils/sessionSlots', () => ({
  ...jest.requireActual('../utils/sessionSlots'),
  findOverlaps: jest.fn(async () => []),
}));
const stub = (o) => require('./support/fakeSupabase.cjs').stubModule(o);
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub({
  generateSessionMeetLink: jest.fn(async () => ({
    success: true, meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'evt_key_1', eventLink: 'https://calendar.google.com/event?eid=k1', method: 'oauth',
  })),
}));
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/availabilityCalendarService', () => ({
  ...jest.requireActual('../utils/availabilityCalendarService'),
  updateAvailabilityOnBooking: jest.fn(async () => true),
}));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const fake = require('./support/fakeSupabase.cjs');
const meetLinkService = require('../utils/meetLinkService');
const emailService = require('../utils/emailService');
const interaktService = require('../utils/interaktService');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const { createManualBooking } = require('../controllers/adminController');
quiet.mockRestore();

const KEY = 'f0c1a7e2-1d2b-4c3d-9e8f-0a1b2c3d4e5f';
const body = (extra = {}) => ({
  client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'individual', scheduled_date: '2031-03-11', scheduled_time: '11:00',
  amount: 1500, payment_received_date: '2031-03-01', payment_method: 'upi', ...extra,
});

async function submit(reqBody) {
  const res = {
    statusCode: 200, body: null, headersSent: false, locals: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; this.headersSent = true; return this; },
    set() { return this; },
    setHeader() {},
    on() {},
  };
  await createManualBooking({ body: reqBody, user: { id: IDS.ops, role: 'operations' }, headers: {}, params: {}, query: {} }, res);
  return res;
}

const live = (table) => fake.rows(table);
const waitForMessages = async () => { for (let i = 0; i < 5; i += 1) await journey.settle(); };

beforeEach(() => {
  fake.reset({ ...journey.seedPeople(), sessions: [], payments: [], manual_booking_requests: [] });
  jest.clearAllMocks();
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await waitForMessages();
  jest.restoreAllMocks();
});

describe('the same request_key twice', () => {
  it('in sequence: the second creates nothing and answers the first one\'s booking', async () => {
    const first = await submit(body({ request_key: KEY }));
    expect(first.statusCode).toBe(201);
    await waitForMessages();
    const second = await submit(body({ request_key: KEY }));
    await waitForMessages();
    expect(second.statusCode).toBe(201);
    expect(second.body).toMatchObject({ success: true, duplicate_submission: true, data: { id: first.body.data.id } });
    expect(live('sessions')).toHaveLength(1);
    expect(live('payments')).toHaveLength(1);
    expect(meetLinkService.generateSessionMeetLink).toHaveBeenCalledTimes(1);
    expect(emailService.sendSessionConfirmation).toHaveBeenCalledTimes(1);
    expect(interaktService.sendBookingConfirmation).toHaveBeenCalledTimes(1);
  });

  it('at the same time: one booking, and both answers name it', async () => {
    const [a, b] = await Promise.all([submit(body({ request_key: KEY })), submit(body({ request_key: KEY }))]);
    await waitForMessages();
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(a.body.data.id).toBe(b.body.data.id);
    expect([a.body.duplicate_submission, b.body.duplicate_submission].filter(Boolean)).toHaveLength(1);
    expect(live('sessions')).toHaveLength(1);
    expect(live('payments')).toHaveLength(1);
    expect(meetLinkService.generateSessionMeetLink).toHaveBeenCalledTimes(1);
    expect(emailService.sendSessionConfirmation).toHaveBeenCalledTimes(1);
  });

  it('a first attempt that fails releases the key: the same form can try again', async () => {
    fake.failNext('sessions', 'insert', { code: 'XX000', message: 'boom' });
    const first = await submit(body({ request_key: KEY }));
    expect(first.statusCode).toBe(500);
    expect(live('manual_booking_requests')).toHaveLength(0);
    const again = await submit(body({ request_key: KEY }));
    expect(again.statusCode).toBe(201);
    expect(again.body.duplicate_submission).toBeUndefined();
    expect(live('sessions')).toHaveLength(1);
    expect(live('manual_booking_requests')).toEqual([expect.objectContaining({ request_key: KEY, session_id: again.body.data.id, created_by: IDS.ops })]);
  });

  it('a different key books again as today (the duplicate-slot check answers 409)', async () => {
    expect((await submit(body({ request_key: KEY }))).statusCode).toBe(201);
    const other = await submit(body({ request_key: 'a1b2c3d4-0000-4000-8000-000000000999' }));
    expect(other.statusCode).toBe(409);
    expect(live('sessions')).toHaveLength(1);
  });
});

describe('no key, or a bad one', () => {
  it('no key: books as today', async () => {
    const res = await submit(body());
    expect(res.statusCode).toBe(201);
    expect(res.body.duplicate_submission).toBeUndefined();
    expect(live('manual_booking_requests')).toHaveLength(0);
  });

  it('no key, submitted twice: 409, and the repeat leaves no payment or calendar event behind', async () => {
    expect((await submit(body())).statusCode).toBe(201);
    const again = await submit(body());
    expect(again.statusCode).toBe(409);
    expect(live('sessions')).toHaveLength(1);
    expect(fake.log.filter((l) => l.table === 'payments' && l.op === 'insert')).toHaveLength(1);
    expect(meetLinkService.generateSessionMeetLink).toHaveBeenCalledTimes(1);
  });

  it.each([['short'], ['has spaces in it'], [42], ['x'.repeat(129)]])('a key of %p answers 400 REQUEST_KEY_INVALID and writes nothing', async (key) => {
    const res = await submit(body({ request_key: key }));
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'REQUEST_KEY_INVALID' });
    expect(live('sessions')).toHaveLength(0);
    expect(live('payments')).toHaveLength(0);
  });

  it('a database without migration 0051 books as today (no guard)', async () => {
    fake.failNext('manual_booking_requests', 'insert', { code: '42P01', message: 'relation "public.manual_booking_requests" does not exist' });
    const res = await submit(body({ request_key: KEY }));
    expect(res.statusCode).toBe(201);
    expect(live('sessions')).toHaveLength(1);
  });
});
