/**
 * Story 5.2 koott-b follow-up (reschedule or cancel in a sheet): three answer shapes the sheet reads.
 *
 *   1. GET /api/clients/sessions/:id answers `cancel_request` and `change_request` exactly as the
 *      list read (GET /api/clients/sessions) does: a client cancellation waiting for Operations
 *      ({ status: 'pending', requested_at }) and an open request task ({ kind, requested_at }).
 *   2. The reschedule's approval rule uses CLIENT_CHANGE_HOURS, not a hard-coded 24: with the
 *      setting at 12, a first reschedule 20 h before the session goes straight through.
 *   3. A reschedule onto a taken time answers 409 with code SLOT_TAKEN (status and message as
 *      before); checkSlotBookable's other refusal (a malformed date or time) stays code-less.
 *
 * And both session reads ask for the therapist's designation and photo, which the pages show.
 *
 * No network: Supabase is in memory, side effects are stubbed.
 */
const path = require('path');

jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn(), refund: jest.fn() } })));
const mockSlotCheck = jest.fn(async () => ({ ok: true }));
jest.mock('../utils/sessionSlots', () => ({
  ...jest.requireActual('../utils/sessionSlots'),
  checkSlotBookable: (...args) => mockSlotCheck(...args),
}));
const stub = (more) => require('./support/fakeSupabase.cjs').stubModule(more);
jest.mock('../utils/emailService', () => stub({
  sendRescheduleNotification: async (mail) => { for (const who of mail.sendOnly || []) if (await mail.begin(who)) await mail.ended(who, 'sent'); return true; },
}));
const mockMoved = jest.fn(async () => ({ success: true }));
jest.mock('../utils/whatsapp', () => require('./support/fakeSupabase.cjs').stubModule({ sendRescheduleNotification: mockMoved }));
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
process.env.CLIENT_CHANGE_HOURS = '12';

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const SESSION = '0e2e0000-0000-4000-8000-0000000005a1';
const OTHER_SESSION = '0e2e0000-0000-4000-8000-0000000005a2';

/** IST date and time `hours` from now, as sessions store them. */
const istIn = (hours) => {
  const t = new Date(Date.now() + 330 * 60000 + hours * 3600000).toISOString();
  return { scheduled_date: t.slice(0, 10), scheduled_time: `${t.slice(11, 13)}:00:00` };
};

const asClient = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);

const seed = ({ hoursAway = 72, rescheduleCount = 0, refundRequests = [], tasks = [] } = {}) => fake.reset({
  ...journey.seedPeople(),
  sessions: [
    { id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'booked', ...istIn(hoursAway), session_type: 'Individual Session', price: 1500, reschedule_count: rescheduleCount },
    { id: OTHER_SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'booked', ...istIn(96), session_type: 'Individual Session', price: 1500 },
  ],
  refund_requests: refundRequests,
  tasks,
  reschedule_requests: [],
  availability: [],
  notifications: [],
  receipts: [],
});

beforeEach(() => {
  seed();
  mockSlotCheck.mockReset();
  mockSlotCheck.mockImplementation(async () => ({ ok: true }));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('1. GET /api/clients/sessions/:id answers the open requests, as the list read does', () => {
  const cancelReq = { id: 'rr-1', session_id: SESSION, client_id: IDS.client, source: 'client_request', status: 'pending', created_at: '2026-12-16T05:00:00.000Z' };
  const task = { id: 'task-1', auto_key: `client_request:reschedule:${SESSION}`, status: 'todo', created_at: '2026-12-16T06:00:00.000Z' };

  it('carries cancel_request and change_request with the list read\'s shapes', async () => {
    seed({ refundRequests: [cancelReq], tasks: [task] });
    const one = await asClient(request(app).get(`/api/clients/sessions/${SESSION}`));
    expect(one.status).toBe(200);
    expect(one.body.data.cancel_request).toEqual({ status: 'pending', requested_at: cancelReq.created_at });
    expect(one.body.data.change_request).toEqual({ kind: 'reschedule', requested_at: task.created_at });

    const list = await asClient(request(app).get('/api/clients/sessions'));
    expect(list.status).toBe(200);
    const fromList = list.body.data.sessions.find((s) => s.id === SESSION);
    expect(one.body.data.cancel_request).toEqual(fromList.cancel_request);
    expect(one.body.data.change_request).toEqual(fromList.change_request);
  });

  it('answers neither key when nothing is open (a closed task or a staff refund don\'t count)', async () => {
    seed({
      refundRequests: [{ ...cancelReq, source: 'admin' }, { ...cancelReq, id: 'rr-2', status: 'refunded' }],
      tasks: [{ ...task, status: 'done' }],
    });
    const one = await asClient(request(app).get(`/api/clients/sessions/${SESSION}`));
    expect(one.status).toBe(200);
    expect(one.body.data).not.toHaveProperty('cancel_request');
    expect(one.body.data).not.toHaveProperty('change_request');
  });

  /** The columns asked of the therapist in the reads of `table`, one list per read. */
  const therapistColumns = (table) => fake.log
    .filter((e) => e.table === table && e.op === 'select' && /psychologist:psychologists/.test(e.select || ''))
    .map((e) => /psychologist:psychologists[^(]*\(([^()]*)\)/.exec(e.select)[1].split(',').map((c) => c.trim()));

  // The pages call a therapist with no designation "Psychologist", a psychiatrist too.
  it('asks for the therapist\'s designation, as the list read does, for sessions and assessment sessions', async () => {
    expect((await asClient(request(app).get(`/api/clients/sessions/${SESSION}`))).status).toBe(200);
    expect(therapistColumns('sessions')).toEqual([expect.arrayContaining(['designation'])]);

    seed();
    expect((await asClient(request(app).get('/api/clients/sessions'))).status).toBe(200);
    for (const table of ['sessions', 'assessment_sessions']) {
      expect(therapistColumns(table)).toEqual([expect.arrayContaining(['designation'])]);
    }
  });

  it('asks for the therapist\'s photo, as the list read does', async () => {
    for (const url of [`/api/clients/sessions/${SESSION}`, '/api/clients/sessions']) {
      seed();
      expect((await asClient(request(app).get(url))).status).toBe(200);
      expect([url, therapistColumns('sessions')]).toEqual([url, [expect.arrayContaining(['profile_picture_url'])]]);
    }
  });

  it('only the asked session\'s requests', async () => {
    seed({ tasks: [{ ...task, auto_key: `client_request:cancel:${OTHER_SESSION}` }] });
    const one = await asClient(request(app).get(`/api/clients/sessions/${SESSION}`));
    expect(one.body.data).not.toHaveProperty('change_request');
  });
});

describe('2. the reschedule approval rule follows CLIENT_CHANGE_HOURS', () => {
  const move = () => asClient(request(app).put(`/api/clients/sessions/${SESSION}/reschedule`))
    .send({ new_date: istIn(120).scheduled_date, new_time: '11:00:00', psychologist_id: IDS.therapist });

  it('a first reschedule 20 h before goes straight through when the setting is 12', async () => {
    seed({ hoursAway: 20 });
    const res = await move();
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Session rescheduled successfully');
    expect(res.body.data?.requiresApproval).toBeUndefined();
    expect(fake.rows('sessions').find((s) => s.id === SESSION).scheduled_date).toBe(istIn(120).scheduled_date);
  });

  // A wrong event is a lost or a doubled message (parallel AWS 7.1).
  it('client and therapist hear of it as a change of this session, made from the version that was read', async () => {
    seed();
    Object.assign(fake.table('sessions').find((s) => s.id === SESSION), { updated_at: '2026-12-01T10:00:00.000001+00:00', google_meet_link: 'https://meet.google.com/abc-defg-hij' });
    fake.table('psychologists')[0].phone = '+919000000002';
    mockMoved.mockClear();
    expect((await move()).status).toBe(200);
    for (let i = 0; i < 50 && mockMoved.mock.calls.length < 2; i += 1) await journey.settle();
    const event = { session: SESSION, therapist: IDS.therapist, change: true, from: '2026-12-01T10:00:00.000001+00:00', retried: true };
    expect(mockMoved.mock.calls.map(([, d]) => [d.recipientRole, d.event])).toEqual([['client', event], [undefined, event]]);
  });

  it('a second reschedule still asks for approval', async () => {
    seed({ hoursAway: 20, rescheduleCount: 1 });
    const res = await move();
    expect(res.status).toBe(200);
    expect(res.body.data.requiresApproval).toBe(true);
  });

  it('closer than the setting is still 409 WITHIN_24H', async () => {
    seed({ hoursAway: 6 });
    const res = await move();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('WITHIN_24H');
  });
});

describe('3. a taken time answers 409 SLOT_TAKEN', () => {
  const move = () => asClient(request(app).put(`/api/clients/sessions/${SESSION}/reschedule`))
    .send({ new_date: istIn(120).scheduled_date, new_time: '11:00:00', psychologist_id: IDS.therapist });

  it('checkSlotBookable marks a taken time with code SLOT_TAKEN (message unchanged)', async () => {
    const { checkSlotBookable } = jest.requireActual('../utils/sessionSlots');
    const taken = await checkSlotBookable({ psychologistId: IDS.therapist, date: istIn(120).scheduled_date, time: '11:00', packageType: 'individual' });
    expect(taken).toEqual({ ok: false, code: 'SLOT_TAKEN', message: 'That time is no longer available for this session. Please pick another slot.' });
    const bad = await checkSlotBookable({ psychologistId: IDS.therapist, date: 'soon', time: '11:00', packageType: 'individual' });
    expect(bad).toEqual({ ok: false, message: 'Please pick a valid date and time.' });
  });

  it('the reschedule passes the code through with today\'s status and message', async () => {
    mockSlotCheck.mockImplementation(async () => ({ ok: false, code: 'SLOT_TAKEN', message: 'That time is no longer available for this session. Please pick another slot.' }));
    const res = await move();
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'SLOT_TAKEN', message: 'That time is no longer available for this session. Please pick another slot.' });
    expect(fake.rows('sessions').find((s) => s.id === SESSION).scheduled_date).toBe(istIn(72).scheduled_date);
  });

  it('a refusal without a code stays code-less, as before', async () => {
    mockSlotCheck.mockImplementation(async () => ({ ok: false, message: 'Please pick a valid date and time.' }));
    const res = await move();
    expect(res.status).toBe(409);
    expect(res.body).not.toHaveProperty('code');
    expect(res.body.message).toBe('Please pick a valid date and time.');
  });
});
