/**
 * Story 12.2, requirement 2 (R12; SB-06; AD-12): only the owner edits availability.
 *
 * /api/availability-controller writes (POST /set, POST /bulk-set, DELETE /:availabilityId,
 * POST /sync-google-calendar):
 *   - a client, or a staff role with no therapist-calendar work (marketing, finance), answers
 *     403 and changes nothing;
 *   - a therapist acts only for themselves: psychologist_id comes from the login; naming another
 *     therapist answers 403 and changes nothing; leaving it out acts for themselves;
 *   - DELETE checks the row's therapist: another therapist's row answers 403 and stays;
 *   - admin, superadmin, HR and operations act for any therapist (utils/staffRoles' "Therapist
 *     availability" area).
 * GET /google-calendar-busy-times answers only { start, end } per busy period, for one
 * therapist, over at most 14 days (never the title, description, location, Meet link or event
 * id); GET /get and GET /time-slots answer as before.
 *
 * Written first: on the code before the fix (5083725) every write ran for whoever named a
 * psychologist_id, DELETE removed any row, a therapist's call without psychologist_id was 400,
 * and busy times carried the calendar's titles, descriptions, locations, Meet links and ids.
 * No network: Supabase is in memory, Google Calendar is mocked.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockGoogle = {
  getBusyTimeSlots: jest.fn(),
  syncCalendarEvents: jest.fn(async () => ({ success: true, externalEvents: [], syncedAt: '2026-12-17T00:00:00.000Z' })),
  hasTimeConflict: jest.fn(async () => false),
};
jest.mock('../utils/googleCalendarService', () => mockGoogle);
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');

const app = journey.buildApp({ '/api/availability-controller': require('../routes/availabilityControllerRoutes') });

const A = '0e2e1222-0000-4000-8000-00000000a001'; // the signed-in therapist
const B = '0e2e1222-0000-4000-8000-00000000b001'; // another therapist
const CLIENT_USER = '0e2e1222-0000-4000-8000-00000000c001';
const ROW_A = '0e2e1222-0000-4000-8000-00000000a0a1';
const ROW_B = '0e2e1222-0000-4000-8000-00000000b0b1';
const staff = { admin: 'u-admin', superadmin: 'u-super', hr: 'u-hr', operations: 'u-ops', marketing: 'u-mkt', finance: 'u-fin' };
const DAY = journey.istDate(10);
const DAY_2 = journey.istDate(11);
const CREDS = { access_token: 'fake-access', refresh_token: 'fake-refresh' };

beforeEach(() => {
  fake.reset({
    psychologists: [
      { id: A, first_name: 'Asha', last_name: 'Therapist', email: 'a@e2e.test', is_active: true, shown_on_site: true, google_calendar_credentials: CREDS },
      { id: B, first_name: 'Bala', last_name: 'Therapist', email: 'b@e2e.test', is_active: true, shown_on_site: true, google_calendar_credentials: CREDS },
    ],
    users: [
      { id: CLIENT_USER, email: 'client@e2e.test', role: 'client', is_active: true },
      ...Object.entries(staff).map(([role, id]) => ({ id, email: `${role}@e2e.test`, role, is_active: true })),
    ],
    clients: [{ id: 'cl-1', user_id: CLIENT_USER, first_name: 'Test', last_name: 'Client' }],
    availability: [
      { id: ROW_A, psychologist_id: A, date: DAY, time_slots: ['10:00'], is_available: true },
      { id: ROW_B, psychologist_id: B, date: DAY, time_slots: ['11:00'], is_available: true },
    ],
    sessions: [],
  });
  jest.clearAllMocks();
  mockGoogle.getBusyTimeSlots.mockResolvedValue({
    busySlots: [{
      start: new Date('2026-12-20T05:00:00.000Z'), end: new Date('2026-12-20T06:00:00.000Z'),
      title: 'Private: dentist', source: 'google_calendar', eventId: 'evt-secret-1',
      hangoutsLink: 'https://meet.google.com/private-link', conferenceData: { entryPoints: [{ uri: 'https://meet.google.com/private-link' }] },
      location: '12 Private Road', description: 'Personal notes', status: 'confirmed',
    }],
    nextSyncToken: 'sync-token',
  });
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

const as = (userId, role) => ({ Authorization: `Bearer ${journey.tokenFor(userId, role)}` });
const THERAPIST_A = as(A, 'psychologist');
const CLIENT = as(CLIENT_USER, 'client');
const send = (method, path, headers, body) => request(app)[method](`/api/availability-controller${path}`).set(headers).send(body);

const setBody = (extra = {}) => ({ date: DAY_2, time_slots: ['09:00', '10:00'], ...extra });
const bulkBody = (extra = {}) => ({ availability_data: [{ date: DAY_2, time_slots: ['09:00'] }], ...extra });
const syncBody = (extra = {}) => ({ start_date: `${DAY}T00:00:00.000Z`, end_date: `${DAY_2}T00:00:00.000Z`, ...extra });

const WRITES = [
  ['POST /set', (h, id) => send('post', '/set', h, setBody(id ? { psychologist_id: id } : {}))],
  ['POST /bulk-set', (h, id) => send('post', '/bulk-set', h, bulkBody(id ? { psychologist_id: id } : {}))],
  ['POST /sync-google-calendar', (h, id) => send('post', '/sync-google-calendar', h, syncBody(id ? { psychologist_id: id } : {}))],
];

const availabilityUnchanged = () => {
  expect(fake.rows('availability').map((r) => [r.id, r.psychologist_id, r.date, r.time_slots])).toEqual([
    [ROW_A, A, DAY, ['10:00']],
    [ROW_B, B, DAY, ['11:00']],
  ]);
  expect(mockGoogle.syncCalendarEvents).not.toHaveBeenCalled();
};

describe('who may not write', () => {
  it.each(WRITES)('%s by a client naming a therapist: 403, nothing changed', async (_n, call) => {
    const res = await call(CLIENT, A);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    availabilityUnchanged();
  });

  it.each(WRITES)('%s by a therapist naming another therapist: 403, nothing changed', async (_n, call) => {
    const res = await call(THERAPIST_A, B);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'NOT_YOUR_AVAILABILITY' });
    availabilityUnchanged();
  });

  it.each(['marketing', 'finance'])('POST /set by %s staff: 403, nothing changed', async (role) => {
    const res = await send('post', '/set', as(staff[role], role), setBody({ psychologist_id: A }));
    expect(res.status).toBe(403);
    availabilityUnchanged();
  });

  it('DELETE another therapist\'s row: 403, the row stays', async () => {
    const res = await send('delete', `/${ROW_B}`, THERAPIST_A);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'NOT_YOUR_AVAILABILITY' });
    availabilityUnchanged();
  });

  it('DELETE by a client: 403, the row stays', async () => {
    const res = await send('delete', `/${ROW_A}`, CLIENT);
    expect(res.status).toBe(403);
    availabilityUnchanged();
  });

  it('without a login: 401', async () => {
    const res = await request(app).post('/api/availability-controller/set').send(setBody({ psychologist_id: A }));
    expect(res.status).toBe(401);
    availabilityUnchanged();
  });
});

describe('a therapist acts for themselves', () => {
  it('POST /set naming themselves, or no one, writes their own day', async () => {
    expect((await send('post', '/set', THERAPIST_A, setBody({ psychologist_id: A }))).status).toBe(200);
    const res = await send('post', '/set', THERAPIST_A, setBody({ date: journey.istDate(12) }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'Availability set successfully', data: { psychologist_id: A } });
    expect(fake.rows('availability').filter((r) => r.psychologist_id === A).map((r) => r.date).sort())
      .toEqual([DAY, DAY_2, journey.istDate(12)].sort());
  });

  it('POST /bulk-set without psychologist_id writes their own days', async () => {
    const res = await send('post', '/bulk-set', THERAPIST_A, bulkBody());
    expect(res.status).toBe(200);
    expect(fake.rows('availability').some((r) => r.psychologist_id === A && r.date === DAY_2)).toBe(true);
    expect(fake.rows('availability').some((r) => r.psychologist_id === B && r.date === DAY_2)).toBe(false);
  });

  it('POST /sync-google-calendar syncs their own calendar', async () => {
    const res = await send('post', '/sync-google-calendar', THERAPIST_A, syncBody({ psychologist_id: A }));
    expect(res.status).toBe(200);
    expect(mockGoogle.syncCalendarEvents).toHaveBeenCalledTimes(1);
    expect(mockGoogle.syncCalendarEvents.mock.calls[0][0].id).toBe(A);
  });

  it('DELETE their own row: deleted', async () => {
    const res = await send('delete', `/${ROW_A}`, THERAPIST_A);
    expect(res.status).toBe(200);
    expect(fake.rows('availability').map((r) => r.id)).toEqual([ROW_B]);
  });
});

describe('staff whose job it is act for any therapist', () => {
  it.each(['admin', 'superadmin', 'hr', 'operations'])('%s: set, bulk-set, sync and delete for another therapist', async (role) => {
    const h = as(staff[role], role);
    expect((await send('post', '/set', h, setBody({ psychologist_id: B }))).status).toBe(200);
    expect((await send('post', '/bulk-set', h, bulkBody({ psychologist_id: B, availability_data: [{ date: journey.istDate(13), time_slots: ['09:00'] }] }))).status).toBe(200);
    expect((await send('post', '/sync-google-calendar', h, syncBody({ psychologist_id: B }))).status).toBe(200);
    expect((await send('delete', `/${ROW_B}`, h)).status).toBe(200);
    expect(fake.rows('availability').some((r) => r.id === ROW_B)).toBe(false);
    expect(fake.rows('availability').filter((r) => r.psychologist_id === B).map((r) => r.date).sort()).toEqual([DAY_2, journey.istDate(13)].sort());
  });

  it('staff still name the therapist: no psychologist_id is 400 as before', async () => {
    const res = await send('post', '/set', as(staff.hr, 'hr'), setBody());
    expect(res.status).toBe(400);
  });
});

describe('GET /google-calendar-busy-times: when, never what', () => {
  const busy = (headers, query) => request(app).get('/api/availability-controller/google-calendar-busy-times').set(headers).query(query);
  const q = (extra = {}) => ({ psychologist_id: A, start_date: '2026-12-20', end_date: '2026-12-27', ...extra });

  it('any signed-in user gets only { start, end } per busy period', async () => {
    const res = await busy(CLIENT, q());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: 'Google Calendar busy times retrieved successfully',
      data: [{ start: '2026-12-20T05:00:00.000Z', end: '2026-12-20T06:00:00.000Z' }],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/dentist|evt-secret|private-link|Private Road|Personal notes/);
  });

  it('a cancelled event is not a busy period', async () => {
    mockGoogle.getBusyTimeSlots.mockResolvedValueOnce({ busySlots: [
      { start: new Date('2026-12-20T05:00:00.000Z'), end: new Date('2026-12-20T06:00:00.000Z'), status: 'cancelled' },
      { start: new Date('2026-12-21T05:00:00.000Z'), end: new Date('2026-12-21T06:00:00.000Z'), status: 'confirmed' },
    ] });
    const res = await busy(CLIENT, q());
    expect(res.body.data).toEqual([{ start: '2026-12-21T05:00:00.000Z', end: '2026-12-21T06:00:00.000Z' }]);
  });

  it('14 days is the most: 15 days answers 400 and Google is not asked', async () => {
    expect((await busy(CLIENT, q({ end_date: '2027-01-03' }))).status).toBe(200);
    const res = await busy(CLIENT, q({ end_date: '2027-01-04' }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'RANGE_TOO_LONG' });
    expect(mockGoogle.getBusyTimeSlots).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['two therapists', { psychologist_id: [A, B] }],
    ['an end before the start', { start_date: '2026-12-27', end_date: '2026-12-20' }],
    ['a date that is not a date', { start_date: 'soon' }],
  ])('%s: 400, Google is not asked', async (_n, extra) => {
    const res = await busy(CLIENT, q(extra));
    expect(res.status).toBe(400);
    expect(mockGoogle.getBusyTimeSlots).not.toHaveBeenCalled();
  });

  it('without a login: 401', async () => {
    const res = await request(app).get('/api/availability-controller/google-calendar-busy-times').query(q());
    expect(res.status).toBe(401);
  });
});

describe('the reads answer as before', () => {
  it('GET /get: a client reads a therapist\'s availability', async () => {
    const res = await request(app).get('/api/availability-controller/get').set(CLIENT).query({ psychologist_id: B });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('GET /time-slots: a client reads a day\'s slots', async () => {
    const res = await request(app).get('/api/availability-controller/time-slots').set(CLIENT).query({ psychologist_id: B, date: DAY });
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(401);
  });
});
