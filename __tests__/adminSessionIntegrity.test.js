/**
 * Story 12.1, requirements 5 and 6 (R12; production 3735dd5 pay-rate half, 452c27a lock-and-
 * audit half; AD-20). Admin controllers called as Express would; Supabase in memory, Google mocked.
 *
 * Requirement 5 — package follow-ups keep the couple type. bookPackageNextSession typed the next
 * session from packages.package_type only, so a Wix-era couple package typed `package` booked
 * its follow-ups as individual package sessions and the therapist was paid the package rate. The
 * new session is now couple when the package is couple OR its sibling sessions are couple; the
 * commission read (computeSessionDoctorWallet) then pays the couple rate. No stored row changes
 * (the data fix for old rows is H2, held).
 *
 * Requirement 6 — a completed session's date stays put. PUT /api/admin/sessions/:id
 * (adminController.updateSession) answers 409 SESSION_COMPLETED with a plain message, and changes
 * nothing, when staff move the date or time of a completed session (reopening it to another
 * status in the same request is still allowed, as 452c27a does); other edits behave as before.
 * Every successful edit writes one SESSION_UPDATED audit entry (protected, booking class) naming
 * the session, the fields changed and who changed them (the request's user), with no clinical
 * text. Payouts are not changed (H1, held).
 *
 * Written first: on the code before the fix the couple follow-up was typed `package`, the
 * completed session moved, and no SESSION_UPDATED entry was written.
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
  generateSessionMeetLink: jest.fn(async () => ({ success: true, meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'evt_new' })),
  updateCalendarEvent: jest.fn(async () => ({ success: true, meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'evt_1' })),
}));
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const fake = require('./support/fakeSupabase.cjs');
const auditLogger = require('../utils/auditLogger');
const meetLinkService = require('../utils/meetLinkService');
const { A, classOf, CLASSES } = require('../utils/auditActions');
const { computeSessionDoctorWallet } = require('../utils/sessionCommission');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const admin = require('../controllers/adminController');
quiet.mockRestore();

const PKG = '0e2e1215-0000-4000-8000-000000000001';
const CPKG = '0e2e1215-0000-4000-8000-000000000002';
const S1 = '0e2e1215-0000-4000-8000-0000000000e1';
const S2 = '0e2e1215-0000-4000-8000-0000000000e2';
const OPS = { id: IDS.ops, role: 'operations', email: 'ops@e2e.test' };

async function call(handler, { body = {}, params = {} } = {}) {
  const res = {
    statusCode: 200, body: null, headersSent: false, locals: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; this.headersSent = true; return this; },
    set() { return this; },
    setHeader() {},
    on() {},
  };
  const req = { body, params, user: OPS, headers: {}, query: {}, method: 'PUT', originalUrl: '/api/admin/sessions/x', path: '/sessions/x' };
  await handler(req, res);
  await journey.settle();
  return { res, req };
}

beforeEach(() => {
  jest.clearAllMocks();
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

// ── Requirement 5 ──────────────────────────────────────────────────────────────────────────
describe('requirement 5: a package follow-up keeps the couple type', () => {
  const sibling = (id, sessionType, date, extra = {}) => ({
    id, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_group_id: CPKG, session_type: sessionType,
    session_count: 3, status: 'completed', scheduled_date: date, scheduled_time: '10:00:00', price: 0, ...extra,
  });
  const seed = (packageType, siblingTypes) => fake.reset({
    ...journey.seedPeople(),
    packages: [{ id: PKG, psychologist_id: IDS.therapist, package_type: packageType, session_count: 3, price: 6000, is_active: true }],
    client_packages: [{ id: CPKG, client_id: IDS.client, package_id: PKG, remaining_sessions: 3 - siblingTypes.length, status: 'active', created_at: '2031-01-01T00:00:00Z' }],
    sessions: siblingTypes.map((t, i) => sibling([S1, S2][i], t, `2031-02-0${i + 1}`)),
  });
  const bookNext = () => call(admin.bookPackageNextSession, {
    body: { client_id: IDS.client, package_id: PKG, package_group_id: CPKG, scheduled_date: '2031-03-11', scheduled_time: '11:00' },
  });
  const newRow = () => fake.rows('sessions').find((s) => ![S1, S2].includes(s.id));

  it('a package typed `package` whose earlier sessions are couple: the follow-up is couple', async () => {
    seed('package_3', ['couple', 'couple']);
    const before = fake.rows('sessions');
    const { res } = await bookNext();
    expect(res.statusCode).toBe(200);
    expect(newRow()).toMatchObject({ session_type: 'couple', package_session_number: 3, session_count: 3 });
    // No stored row changes (H2).
    expect(fake.rows('sessions').filter((s) => [S1, S2].includes(s.id))).toEqual(before);
  });

  it('the commission read then pays the couple rate, not the package rate', async () => {
    seed('package_3', ['couple']);
    await bookNext();
    const dc = { doctor_commission_packages: { couple_package_3_followup: 1200, package_3_followup: 600 } };
    expect(computeSessionDoctorWallet(newRow(), dc, null, { isFirstSession: false })).toBe(400);
  });

  it.each([['Couple Session'], ['cpl']])('a sibling typed %p counts as couple', async (type) => {
    seed('package_3', [type]);
    await bookNext();
    expect(newRow().session_type).toBe('couple');
  });

  it('a package typed couple behaves as today', async () => {
    seed('couple_package_3', ['package']);
    await bookNext();
    expect(newRow().session_type).toBe('couple');
  });

  it('a package with individual siblings stays a package', async () => {
    seed('package_3', ['package', 'Package Session']);
    await bookNext();
    expect(newRow().session_type).toBe('package');
  });
});

// ── Requirement 6 ──────────────────────────────────────────────────────────────────────────
describe('requirement 6: a completed session\'s date stays put; every edit is audited', () => {
  const SESSION = '0e2e1216-0000-4000-8000-0000000000f1';
  const seed = (extra = {}) => fake.reset({
    ...journey.seedPeople(),
    sessions: [{
      id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'completed', scheduled_date: '2026-11-20',
      scheduled_time: '10:00:00', price: 1500, therapist_commission: 600, session_type: 'individual', google_calendar_event_id: 'evt_1',
      session_notes: 'therapist private notes', ...extra,
    }],
  });
  const edit = (body) => call(admin.updateSession, { body, params: { sessionId: SESSION } });
  const stored = () => fake.rows('sessions')[0];
  const sessionUpdated = () => auditLogger.logRequest.mock.calls.filter((c) => c[1] === A.SESSION_UPDATED);

  it.each([
    ['the date', { scheduled_date: '2026-11-27' }],
    ['the time', { scheduled_time: '12:00' }],
    ['both', { scheduled_date: '2026-11-27', scheduled_time: '12:00' }],
  ])('moving %s of a completed session answers 409 SESSION_COMPLETED and changes nothing', async (_label, body) => {
    seed();
    const before = stored();
    const { res } = await edit(body);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'SESSION_COMPLETED', message: "This session is completed; its date can't be changed." });
    expect(stored()).toEqual(before);
    expect(meetLinkService.updateCalendarEvent).not.toHaveBeenCalled();
    expect(meetLinkService.generateSessionMeetLink).not.toHaveBeenCalled();
    expect(sessionUpdated()).toHaveLength(0);
  });

  it('the same date and time sent back (no move) with another edit behaves as today', async () => {
    seed();
    const { res } = await edit({ scheduled_date: '2026-11-20', scheduled_time: '10:00', price: 1800 });
    expect(res.statusCode).toBe(200);
    expect(stored()).toMatchObject({ price: 1800, status: 'completed', scheduled_date: '2026-11-20' });
  });

  it('reopening it (status back to booked) in the same request may move it, as 452c27a allows', async () => {
    seed();
    const { res } = await edit({ status: 'booked', scheduled_date: '2026-12-27' });
    expect(res.statusCode).toBe(200);
    expect(stored()).toMatchObject({ status: 'booked', scheduled_date: '2026-12-27' });
  });

  it('a booked session still moves as today', async () => {
    seed({ status: 'booked' });
    const { res } = await edit({ scheduled_date: '2031-03-12' });
    expect(res.statusCode).toBe(200);
    expect(stored()).toMatchObject({ scheduled_date: '2031-03-12', status: 'rescheduled' });
  });

  it('every edit writes one SESSION_UPDATED entry (booking, protected): the session, the fields changed, who', async () => {
    seed({ status: 'booked' });
    const { res, req } = await edit({ scheduled_date: '2031-03-12', price: 1800 });
    expect(res.statusCode).toBe(200);
    expect(classOf(A.SESSION_UPDATED)).toBe(CLASSES.BOOKING);
    const calls = sessionUpdated();
    expect(calls).toHaveLength(1);
    const [who, , resource, resourceId, details] = calls[0];
    expect(who).toBe(req);
    expect(who.user).toMatchObject({ id: IDS.ops, role: 'operations' });
    expect(resource).toBe('session');
    expect(resourceId).toBe(SESSION);
    expect(details.fields).toEqual(expect.arrayContaining(['scheduled_date', 'price', 'status']));
    expect(details.changes).toMatchObject({
      scheduled_date: { from: '2026-11-20', to: '2031-03-12' },
      price: { from: 1500, to: 1800 },
      status: { from: 'booked', to: 'rescheduled' },
    });
  });

  it('an edit of notes, summary or report names the field, never its text', async () => {
    seed();
    const { res } = await edit({ status_was: 'completed', notes: 'NOTE-TEXT-1', summary: 'SUMMARY-TEXT-2', report: 'REPORT-TEXT-3', session_notes: 'STAFF-TEXT-4' });
    expect(res.statusCode).toBe(200);
    const calls = sessionUpdated();
    expect(calls).toHaveLength(1);
    const details = calls[0][4];
    expect(details.fields).toEqual(expect.arrayContaining(['notes', 'summary', 'report']));
    expect(JSON.stringify(details)).not.toMatch(/NOTE-TEXT|SUMMARY-TEXT|REPORT-TEXT|STAFF-TEXT|private notes/);
  });

  it('an edit that changes nothing still writes its one entry, with no fields', async () => {
    seed();
    const { res } = await edit({ price: 1500 });
    expect(res.statusCode).toBe(200);
    const calls = sessionUpdated();
    expect(calls).toHaveLength(1);
    expect(calls[0][4]).toMatchObject({ fields: [], changes: {} });
  });
});
