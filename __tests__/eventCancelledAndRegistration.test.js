/**
 * Story 6.4, requirements 5 and 6 (R6; W4; migration 0050).
 *
 * 5. Events answer their times and a cancelled state:
 *    GET /api/event-pages/public(/:slug)   each event keeps starts_at / ends_at, adds
 *                                          cancelled (boolean) and cancelled_at (ISO | null)
 *    POST / PUT /api/event-pages/admin…    staff save starts_at, ends_at (an end before the
 *                                          start 400) and cancelled; clears `events`
 * 6. A signed-in user registers for an event and cancels:
 *    POST / GET / DELETE /api/events/:slug/registration (the koott_session cookie)
 *    with every refusal; staff still read the old phone-keyed rows; workshop-register unchanged.
 *
 * The real server.js app on the in-memory fake Supabase; email and WhatsApp are mocks;
 * koott-f's revalidate webhook is a mocked fetch. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());
jest.mock('../utils/emailService', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../utils/whatsappTemplateService', () => require('./support/fakeSupabase.cjs').stubModule());

const crypto = require('crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const HOOK = 'http://koott-f.test/api/revalidate';
const SECRET = 'test-revalidate-secret';
const realFetch = global.fetch;
const hookFetch = jest.fn();
global.fetch = (url, init) => (String(url) === HOOK ? hookFetch(url, init) : realFetch(url, init));

const app = loadServer(require, { FRONTEND_REVALIDATE_URL: HOOK, FRONTEND_REVALIDATE_SECRET: SECRET });
let srv;
beforeAll(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  srv = await listen(app);
});
afterAll(() => { global.fetch = realFetch; jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');
const logger = require('../utils/logger');
const emailService = require('../utils/emailService');
const whatsapp = require('../utils/whatsappTemplateService');

const ORIGIN = 'http://localhost:3000';
const id = (n) => `0e2e0000-0000-4000-8000-0000000065${String(n).padStart(2, '0')}`;
const USER = id(1);
const CLIENT_ROW = id(2);
const OTHER_USER = id(3);
const MARKETING = id(4);
const OPERATIONS = id(5);
const THERAPIST = id(6);
const EV = { open: id(11), cancelled: id(12), ended: id(13), noLink: id(14), draft: id(15), noEnd: id(16) };
const LINK = 'https://meet.google.com/abc-defg-hij';
const FUTURE = new Date(Date.now() + 7 * 864e5).toISOString();
const FUTURE_END = new Date(Date.now() + 7 * 864e5 + 3600e3).toISOString();
const PAST = '2025-04-12T13:30:00.000Z';
const PAST_END = '2025-04-12T14:30:00.000Z';

const event = (o) => ({
  is_published: true, starts_at: FUTURE, ends_at: FUTURE_END, cancelled_at: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  content: { seo_title: `${o.title} | Koott`, cms_data: { sessionJoinUrl: LINK, hero: { title: o.title } } }, ...o,
});

const seed = () => fake.reset({
  users: [
    { id: USER, email: 'Asha@Example.invalid', name: 'Asha User', role: 'client', is_active: true, phone_number: null },
    { id: OTHER_USER, email: 'ben@example.invalid', name: 'Ben Other', role: 'client', is_active: true, phone_number: '9000000002' },
    { id: MARKETING, email: 'mk-65@e2e.test', role: 'marketing', is_active: true },
    { id: OPERATIONS, email: 'ops-65@e2e.test', role: 'operations', is_active: true },
  ],
  clients: [{ id: CLIENT_ROW, user_id: USER, first_name: 'Asha', last_name: 'K', email: 'asha@example.invalid', phone_number: '9000000001' }],
  psychologists: [{ id: THERAPIST, email: 't-65@e2e.test', is_active: true }],
  event_pages: [
    event({ id: EV.open, slug: 'anxiety-workshop', title: 'Anxiety workshop' }),
    event({ id: EV.cancelled, slug: 'cancelled-talk', title: 'Cancelled talk', cancelled_at: '2026-12-10T09:00:00.000Z' }),
    event({ id: EV.ended, slug: 'marital-conflict-workshop-april', title: 'Marital Conflict Workshop - April', starts_at: PAST, ends_at: PAST_END }),
    event({ id: EV.noLink, slug: 'no-link-yet', title: 'No link yet', content: { cms_data: {} } }),
    event({ id: EV.draft, slug: 'draft-event', title: 'Draft', is_published: false }),
    event({ id: EV.noEnd, slug: 'no-end', title: 'No end', starts_at: PAST, ends_at: null }),
  ],
  event_registrations: [
    // phone-keyed workshop rows from before (no user_id, no cancelled_at)
    { id: id(21), event_slug: 'anxiety-workshop', name: 'Walk In', email: 'walkin@example.invalid', phone: '9000000009', status: 'active', attendance_status: 'registered', metadata: { country_code: '+91', whatsapp_e164: '+919000000009', session_join_url: LINK, event_title: 'Anxiety workshop' }, created_at: '2026-12-02T00:00:00Z' },
  ],
  teams: [],
});

beforeEach(() => {
  hookFetch.mockReset();
  hookFetch.mockResolvedValue({ ok: true, status: 200 });
  emailService.sendEventRegistrationConfirmation.mockClear();
  whatsapp.sendBookingConfirmationTemplate.mockClear();
  globalCache.clear();
  seed();
});

const settle = () => new Promise((r) => setTimeout(r, 40));
const sentTags = () => hookFetch.mock.calls.map(([, init]) => JSON.parse(init.body).tags);
const session = (userId = USER, role = 'client') => jwt.sign({ userId, role, iat_ms: Date.now(), jti: crypto.randomUUID() }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
let ip = 0;
const browser = (method, path, { as = USER, role = 'client', origin = ORIGIN } = {}) => {
  const r = request(srv)[method](path).set('Cookie', `koott_session=${session(as, role)}`).set('X-Forwarded-For', `192.0.2.${(ip += 1) % 250}`);
  return origin ? r.set('Origin', origin) : r;
};
const staff = (userId, role, r) => r.set('Authorization', `Bearer ${journey.tokenFor(userId, role)}`).set('Origin', ORIGIN).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`);
const REG = (slug) => `/api/events/${slug}/registration`;
const userRows = () => fake.rows('event_registrations').filter((r) => r.user_id);

describe('requirement 5: events answer their times and a cancelled state', () => {
  test('GET /api/event-pages/public: starts_at / ends_at kept, cancelled and cancelled_at added', async () => {
    const res = await request(srv).get('/api/event-pages/public').expect(200);
    const bySlug = Object.fromEntries(res.body.data.map((e) => [e.slug, e]));
    expect(bySlug['anxiety-workshop']).toMatchObject({ starts_at: FUTURE, ends_at: FUTURE_END, cancelled: false, cancelled_at: null, status: 'published' });
    expect(bySlug['cancelled-talk']).toMatchObject({ cancelled: true, cancelled_at: '2026-12-10T09:00:00.000Z' });
    expect(bySlug).not.toHaveProperty('draft-event');
    res.body.data.forEach((e) => expect(e).not.toHaveProperty('joinUrl'));
  });

  test('GET /api/event-pages/public/:slug: the same keys; a row from before 0050 answers false / null', async () => {
    const one = await request(srv).get('/api/event-pages/public/cancelled-talk').expect(200);
    expect(one.body.data).toMatchObject({ slug: 'cancelled-talk', cancelled: true, cancelled_at: '2026-12-10T09:00:00.000Z', starts_at: FUTURE, ends_at: FUTURE_END });
    fake.reset({ event_pages: [{ id: 'old', slug: 'old', is_published: true, content: {} }] });
    globalCache.clear();
    const old = await request(srv).get('/api/event-pages/public/old').expect(200);
    expect(old.body.data).toMatchObject({ cancelled: false, cancelled_at: null, starts_at: null, ends_at: null });
  });

  test('PUT saves starts_at / ends_at as ISO and clears `events`', async () => {
    const res = await staff(MARKETING, 'marketing', request(srv).put(`/api/event-pages/admin/${EV.noEnd}`))
      .send({ starts_at: '2027-01-10T10:00:00+05:30', ends_at: '2027-01-10T11:30:00+05:30' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ starts_at: '2027-01-10T04:30:00.000Z', ends_at: '2027-01-10T06:00:00.000Z', cancelled: false });
    expect(fake.rows('event_pages').find((e) => e.id === EV.noEnd)).toMatchObject({ starts_at: '2027-01-10T04:30:00.000Z', ends_at: '2027-01-10T06:00:00.000Z' });
    await settle();
    expect(sentTags()).toEqual([['events']]);
  });

  test('cancelled true sets cancelled_at to now; false clears it; true again keeps the first time', async () => {
    const before = Date.now();
    const on = await staff(MARKETING, 'marketing', request(srv).put(`/api/event-pages/admin/${EV.open}`)).send({ cancelled: true });
    expect(on.status).toBe(200);
    expect(on.body.data.cancelled).toBe(true);
    const at = fake.rows('event_pages').find((e) => e.id === EV.open).cancelled_at;
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before - 5);
    expect(on.body.data.cancelled_at).toBe(at);
    const again = await staff(MARKETING, 'marketing', request(srv).put(`/api/event-pages/admin/${EV.cancelled}`)).send({ cancelled: true });
    expect(again.body.data.cancelled_at).toBe('2026-12-10T09:00:00.000Z');
    const off = await staff(MARKETING, 'marketing', request(srv).put(`/api/event-pages/admin/${EV.open}`)).send({ cancelled: false });
    expect(off.body.data).toMatchObject({ cancelled: false, cancelled_at: null });
    expect(fake.rows('event_pages').find((e) => e.id === EV.open).cancelled_at).toBeNull();
    await settle();
    expect(sentTags()).toEqual([['events'], ['events'], ['events']]);
  });

  test('POST creates with times and a cancelled flag; empty times → null', async () => {
    const res = await staff(MARKETING, 'marketing', request(srv).post('/api/event-pages/admin'))
      .send({ slug: 'new-talk', status: 'published', starts_at: '2027-02-01T10:00:00Z', ends_at: '', cancelled: false });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ slug: 'new-talk', starts_at: '2027-02-01T10:00:00.000Z', ends_at: null, cancelled: false, cancelled_at: null });
  });

  test.each([
    ['an end before the start', { starts_at: '2027-01-10T10:00:00Z', ends_at: '2027-01-10T09:00:00Z' }],
    ['an end before the stored start', { ends_at: '2020-01-01T00:00:00Z' }],
    ['a start that is not a date', { starts_at: 'next tuesday' }],
    ['a start that is a number', { starts_at: 1736503200000 }],
    ['cancelled that is not a boolean', { cancelled: 'yes' }],
  ])('400 for %s; nothing written or cleared', async (_, body) => {
    const before = fake.rows('event_pages');
    const res = await staff(MARKETING, 'marketing', request(srv).put(`/api/event-pages/admin/${EV.open}`)).send(body);
    expect(res.status).toBe(400);
    expect(fake.rows('event_pages')).toEqual(before);
    const created = await staff(MARKETING, 'marketing', request(srv).post('/api/event-pages/admin')).send({ slug: 'refused-event', starts_at: '2030-01-01T00:00:00Z', ...body });
    expect(created.status).toBe(400);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
  });
});

describe('requirement 6: a signed-in user registers, reads and cancels', () => {
  test('POST stores one row with the account\'s details and answers 201 { registered, registeredAt, joinUrl }', async () => {
    const res = await browser('post', REG('anxiety-workshop'));
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, message: expect.any(String), data: { registered: true, registeredAt: expect.any(String), joinUrl: LINK } });
    const rows = userRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_slug: 'anxiety-workshop', user_id: USER, name: 'Asha K', email: 'asha@example.invalid', phone: '9000000001', status: 'active',
      metadata: { event_title: 'Anxiety workshop', whatsapp_e164: '+919000000001', session_join_url: LINK },
    });
    expect(rows[0].cancelled_at == null).toBe(true);
    expect(res.body.data.registeredAt).toBe(rows[0].created_at);
  });

  test('POST sends the workshop route\'s email and WhatsApp (same templates, same arguments, and the row the staff task names if the email fails)', async () => {
    await browser('post', REG('anxiety-workshop')).expect(201);
    await settle();
    expect(emailService.sendEventRegistrationConfirmation.mock.calls).toEqual([[{ to: 'asha@example.invalid', fullName: 'Asha K', eventTitle: 'Anxiety workshop', sessionJoinUrl: LINK, registrationId: userRows()[0].id }]]);
    expect(whatsapp.sendBookingConfirmationTemplate.mock.calls).toEqual([['+919000000001', { clientName: 'Asha K', date: 'Anxiety workshop', time: 'TBA', meetLink: LINK }]]);

    // today's workshop route, for the same person and event: the same two calls
    emailService.sendEventRegistrationConfirmation.mockClear();
    whatsapp.sendBookingConfirmationTemplate.mockClear();
    await request(srv).post('/api/events/workshop-register').set('X-Forwarded-For', '192.0.2.250')
      .send({ fullName: 'Asha K', email: 'asha@example.invalid', countryCode: '+91', phone: '9000000001', eventSlug: 'anxiety-workshop' }).expect(200);
    await settle();
    expect(emailService.sendEventRegistrationConfirmation.mock.calls).toEqual([[{ to: 'asha@example.invalid', fullName: 'Asha K', eventTitle: 'Anxiety workshop', sessionJoinUrl: LINK, registrationId: fake.rows('event_registrations').at(-1).id }]]);
    expect(whatsapp.sendBookingConfirmationTemplate.mock.calls).toEqual([['+919000000001', { clientName: 'Asha K', date: 'Anxiety workshop', time: 'TBA', meetLink: LINK }]]);
  });

  test('POST records the Operations lead, linked to the client', async () => {
    await browser('post', REG('anxiety-workshop')).expect(201);
    await settle();
    const [row] = userRows();
    expect(fake.rows('leads')).toEqual([expect.objectContaining({ source: 'event', source_ref: row.id, source_detail: 'Anxiety workshop', client_id: CLIENT_ROW })]);
  });

  test('a second POST answers 200 with the same row, stores nothing and sends nothing', async () => {
    const first = await browser('post', REG('anxiety-workshop')).expect(201);
    await settle();
    emailService.sendEventRegistrationConfirmation.mockClear();
    whatsapp.sendBookingConfirmationTemplate.mockClear();
    const second = await browser('post', REG('anxiety-workshop'));
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual(first.body.data);
    expect(userRows()).toHaveLength(1);
    await settle();
    expect(emailService.sendEventRegistrationConfirmation).not.toHaveBeenCalled();
    expect(whatsapp.sendBookingConfirmationTemplate).not.toHaveBeenCalled();
  });

  test('a parallel POST that loses the unique index answers 200 with the winner\'s row', async () => {
    const winner = { id: id(30), event_slug: 'anxiety-workshop', user_id: USER, created_at: '2026-12-13T08:00:00.000Z', cancelled_at: null, metadata: {} };
    const realFrom = require('../config/supabase').supabaseAdmin.from;
    let reads = 0;
    // the first open-registration read sees nothing; the insert hits 23505; the re-read sees the winner
    fake.failNext('event_registrations', 'insert', { code: '23505', message: 'duplicate key value violates unique constraint "event_registrations_open_user_idx"' });
    require('../config/supabase').supabaseAdmin.from = (t) => {
      const q = realFrom(t);
      if (t === 'event_registrations') {
        const realLimit = q.limit;
        q.limit = (n) => { reads += 1; if (reads === 2) fake.reset({ ...snapshot(), event_registrations: [winner] }); return realLimit(n); };
      }
      return q;
    };
    try {
      const res = await browser('post', REG('anxiety-workshop'));
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ registered: true, registeredAt: winner.created_at, joinUrl: LINK });
    } finally {
      require('../config/supabase').supabaseAdmin.from = realFrom;
    }
  });

  test('GET: { registered: false, registeredAt: null, joinUrl: null } before; the state after; private, not cached', async () => {
    const before = await browser('get', REG('anxiety-workshop'));
    expect(before.status).toBe(200);
    expect(before.body.data).toEqual({ registered: false, registeredAt: null, joinUrl: null });
    expect(before.headers['cache-control']).toBe('private, no-store');
    const made = await browser('post', REG('anxiety-workshop')).expect(201);
    const after = await browser('get', REG('anxiety-workshop')).expect(200);
    expect(after.body.data).toEqual(made.body.data);
    // another user is not registered
    const other = await browser('get', REG('anxiety-workshop'), { as: OTHER_USER }).expect(200);
    expect(other.body.data).toEqual({ registered: false, registeredAt: null, joinUrl: null });
  });

  test('DELETE sets cancelled_at and answers { registered: false }; a second DELETE 404; registering again makes a new row', async () => {
    await browser('post', REG('anxiety-workshop')).expect(201);
    await settle();
    emailService.sendEventRegistrationConfirmation.mockClear();
    const del = await browser('delete', REG('anxiety-workshop'));
    expect(del.status).toBe(200);
    expect(del.body.data).toEqual({ registered: false });
    expect(userRows()[0].cancelled_at).toEqual(expect.any(String));
    await settle();
    expect(emailService.sendEventRegistrationConfirmation).not.toHaveBeenCalled();
    expect((await browser('get', REG('anxiety-workshop'))).body.data).toEqual({ registered: false, registeredAt: null, joinUrl: null });
    const again = await browser('delete', REG('anxiety-workshop'));
    expect(again.status).toBe(404);
    expect(again.body.success).toBe(false);
    expect((await browser('post', REG('anxiety-workshop'))).status).toBe(201);
    expect(userRows()).toHaveLength(2);
    expect(userRows().filter((r) => r.cancelled_at == null)).toHaveLength(1);
  });

  test('DELETE with no registration at all: 404', async () => {
    expect((await browser('delete', REG('anxiety-workshop'))).status).toBe(404);
  });

  test.each(['get', 'post', 'delete'])('signed out: %s answers 401', async (method) => {
    const res = await request(srv)[method](REG('anxiety-workshop')).set('Origin', ORIGIN);
    expect(res.status).toBe(401);
    expect(userRows()).toHaveLength(0);
  });

  test.each(['get', 'post', 'delete'])('unknown or unpublished event: %s answers 404', async (method) => {
    expect((await browser(method, REG('no-such-event'))).status).toBe(404);
    expect((await browser(method, REG('draft-event'))).status).toBe(404);
    expect(userRows()).toHaveLength(0);
  });

  test('a cancelled event: POST 409 EVENT_CANCELLED, nothing stored or sent', async () => {
    const res = await browser('post', REG('cancelled-talk'));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'EVENT_CANCELLED', message: 'This event has been cancelled.' });
    expect(userRows()).toHaveLength(0);
    await settle();
    expect(emailService.sendEventRegistrationConfirmation).not.toHaveBeenCalled();
  });

  test('an ended event (ends_at past): POST 409 EVENT_ENDED', async () => {
    const res = await browser('post', REG('marital-conflict-workshop-april'));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'EVENT_ENDED', message: 'This event has ended.' });
    expect(userRows()).toHaveLength(0);
  });

  test('an event with no ends_at is never refused as ended', async () => {
    expect((await browser('post', REG('no-end'))).status).toBe(201);
  });

  test('an event with no session link refuses as the workshop route does (503, its message); nothing stored or sent', async () => {
    const res = await browser('post', REG('no-link-yet'));
    const workshop = await request(srv).post('/api/events/workshop-register').set('X-Forwarded-For', '192.0.2.251')
      .send({ fullName: 'Asha K', email: 'asha@example.invalid', countryCode: '+91', phone: '9000000001', eventSlug: 'no-link-yet' });
    expect(res.status).toBe(503);
    expect(workshop.status).toBe(503);
    expect(res.body.message).toBe(workshop.body.message);
    expect(fake.rows('event_registrations')).toHaveLength(1); // only the old workshop row
    await settle();
    expect(emailService.sendEventRegistrationConfirmation).not.toHaveBeenCalled();
  });

  test('a therapist session (no users row) is refused 403 NOT_A_USER_ACCOUNT', async () => {
    const res = await browser('post', REG('anxiety-workshop'), { as: THERAPIST, role: 'psychologist' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOT_A_USER_ACCOUNT');
  });

  test('a cookie write from an origin that is not listed is refused (403); nothing stored', async () => {
    expect((await browser('post', REG('anxiety-workshop'), { origin: 'https://evil.example' })).status).toBe(403);
    expect((await browser('delete', REG('anxiety-workshop'), { origin: null })).status).toBe(403);
    expect(userRows()).toHaveLength(0);
  });

  test('joinUrl never appears in the public event reads', async () => {
    await browser('post', REG('anxiety-workshop')).expect(201);
    const list = await request(srv).get('/api/event-pages/public').expect(200);
    const one = await request(srv).get('/api/event-pages/public/anxiety-workshop').expect(200);
    [list.body, one.body].forEach((b) => expect(JSON.stringify(b)).not.toContain('"joinUrl"'));
  });

  test('no name, email or phone is logged on register, read or cancel', async () => {
    const cap = logger.capture();
    try {
      fake.failNext('leads', 'insert', { message: 'boom' }); // a failing side path still logs nothing personal
      await browser('post', REG('anxiety-workshop')).expect(201);
      await browser('get', REG('anxiety-workshop')).expect(200);
      await browser('delete', REG('anxiety-workshop')).expect(200);
      await settle();
    } finally { cap.restore(); }
    const text = cap.text();
    ['asha@example.invalid', 'Asha K', '9000000001', '+919000000001', LINK].forEach((v) => expect(text).not.toContain(v));
  });

  test('before 0050 (no user_id column): 503, nothing stored', async () => {
    fake.failNext('event_registrations', 'select', { code: '42703', message: 'column event_registrations.user_id does not exist' });
    const res = await browser('post', REG('anxiety-workshop'));
    expect(res.status).toBe(503);
    expect(userRows()).toHaveLength(0);
  });
});

describe('requirement 6: staff still read the old rows; the workshop route is unchanged', () => {
  test('/api/admin/event-registrations (paged): the phone-keyed row as before, the user row with user_id and cancelled_at', async () => {
    await browser('post', REG('anxiety-workshop')).expect(201);
    await browser('post', REG('no-end'), { as: OTHER_USER }).expect(201);
    await browser('delete', REG('no-end'), { as: OTHER_USER }).expect(200);
    const res = await staff(MARKETING, 'marketing', request(srv).get('/api/admin/event-registrations?page=1&limit=50')).expect(200);
    const regs = res.body.data.registrations;
    expect(regs).toHaveLength(3);
    const old = regs.find((r) => r.id === id(21));
    expect(old).toMatchObject({ event_slug: 'anxiety-workshop', full_name: 'Walk In', email: 'walkin@example.invalid', phone: '9000000009', whatsapp_e164: '+919000000009', country_code: '+91', attendance_status: 'registered', user_id: null, cancelled_at: null });
    expect(regs.find((r) => r.user_id === USER)).toMatchObject({ full_name: 'Asha K', cancelled_at: null });
    expect(regs.find((r) => r.user_id === OTHER_USER).cancelled_at).toEqual(expect.any(String));
  });

  test('/api/admin/event-registrations (grouped by event, operations): both kinds of row', async () => {
    await browser('post', REG('anxiety-workshop')).expect(201);
    const res = await staff(OPERATIONS, 'operations', request(srv).get('/api/admin/event-registrations')).expect(200);
    const ev = res.body.data.events.find((e) => e.event_slug === 'anxiety-workshop');
    expect(ev.registrations.map((r) => [r.full_name, r.user_id])).toEqual(expect.arrayContaining([['Walk In', null], ['Asha K', USER]]));
  });

  test('before 0050 the staff list still answers the old rows (no user_id / cancelled_at columns)', async () => {
    fake.failNext('event_registrations', 'select', { code: '42703', message: 'column event_registrations.user_id does not exist' });
    const res = await staff(MARKETING, 'marketing', request(srv).get('/api/admin/event-registrations?page=1&limit=50')).expect(200);
    expect(res.body.data.registrations).toEqual([expect.objectContaining({ id: id(21), full_name: 'Walk In', user_id: null, cancelled_at: null })]);
  });

  test('POST /api/events/workshop-register still stores a phone-keyed row (no user_id) and answers as before', async () => {
    const res = await request(srv).post('/api/events/workshop-register').set('X-Forwarded-For', '192.0.2.252')
      .send({ fullName: 'Walk Two', email: 'two@example.invalid', countryCode: '+91', phone: '9000000008', eventSlug: 'anxiety-workshop' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: "Thank you — we've received your registration.", data: null });
    const row = fake.rows('event_registrations').find((r) => r.email === 'two@example.invalid');
    expect(row).not.toHaveProperty('user_id');
    expect(row).toMatchObject({ event_slug: 'anxiety-workshop', name: 'Walk Two', phone: '9000000008', status: 'active' });
  });
});

/** The tables as they are now (for the race test's reseed). */
function snapshot() {
  const names = ['users', 'clients', 'psychologists', 'event_pages', 'event_registrations', 'teams', 'leads'];
  return Object.fromEntries(names.map((n) => [n, fake.rows(n)]));
}
