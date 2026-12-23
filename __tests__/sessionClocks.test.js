/**
 * Story 5.8, criterion 8: 24 hours are 24 hours in India, on a server in UTC and on one in India.
 *
 * `npm run test:zones` runs this file under both clocks. Each case is timed to the minute with a
 * fixed clock, for sessions at 00:10 and 23:50 too. The last part reads the source: new code that
 * reads an India date and time in the server's own zone fails here. Made-up people, no network.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ payments: { fetch: jest.fn(async (id) => ({ id, status: 'captured', amount: 150000, amount_refunded: 0 })), refund: jest.fn(async () => ({ id: 'rfnd_1', status: 'processed', amount: 150000 })), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) } })));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
['emailService', 'interaktService', 'meetLinkService', 'userInteractionLogger', 'auditLogger'].forEach((m) => jest.doMock(`../utils/${m}`, stub));
jest.doMock('../services/sessionReminderService', stub);
const mockGoogle = { getBusyTimeSlots: jest.fn(), hasTimeConflict: jest.fn(async () => false) };
jest.mock('../utils/googleCalendarService', () => mockGoogle);

const fs = require('fs');
const path = require('path');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');

const { IDS } = journey;
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const HOUR = 3600000;
const ist = (ymd, time) => new Date(`${ymd}T${time}:00+05:30`).getTime();
const id = (n) => `0e2e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const S1 = id(1001);
const label = (h) => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? 'AM' : 'PM'}`;

let app;
let ip = 0;
beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'hrtime'] });
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
  app = journey.buildApp({
    '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
  });
});
afterEach(() => journey.settle());
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const row = (sid, date, time, more = {}) => ({ id: sid, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, session_type: 'Individual Session', status: 'booked', scheduled_date: date, scheduled_time: `${time}:00`, price: 1500, payment_id: id(1100), reschedule_count: 0, created_at: '2027-01-01T00:00:00Z', ...more });
const seed = (sessions, more = {}) => fake.reset({
  ...journey.seedPeople(),
  availability: ['2027-01-14', '2027-01-20'].map((date, i) => ({ id: id(1200 + i), psychologist_id: IDS.therapist, date, time_slots: Array.from({ length: 24 }, (_, h) => label(h)), is_available: true })),
  payments: [{ id: id(1100), client_id: IDS.client, session_id: S1, amount: 1500, currency: 'INR', status: 'success', razorpay_payment_id: 'pay_CLOCK1' }],
  sessions, slot_locks: [], refund_requests: [], assessment_sessions: [], packages: [], client_packages: [], psychologist_recurring_blocks: [], ...more,
});
const as = (r) => { ip += 1; return r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`).set('X-Forwarded-For', `10.1.${ip >> 8}.${ip & 255}`); };
const move = (date, time) => as(request(app).put(`/api/clients/sessions/${S1}/reschedule`)).send({ new_date: date, new_time: `${time}:00`, psychologist_id: IDS.therapist });
const cancel = () => as(request(app).put(`/api/clients/sessions/${S1}/cancel`)).send({});

describe(`the 24-hour rule (process zone: ${ZONE})`, () => {
  const LEADS = [['21 hours', 21 * HOUR, 409], ['23 hours 59 minutes', 24 * HOUR - 60000, 409], ['exactly 24 hours', 24 * HOUR, 200]];
  const table = ['00:10', '10:00', '23:50'].flatMap((t) => LEADS.map(([name, lead, expected]) => [t, name, lead, expected]));
  it.each(table)('a session at %s, %s ahead: moving and cancelling answer the same', async (time, _name, lead, expected) => {
    jest.setSystemTime(ist('2027-01-16', time) - lead);
    seed([row(S1, '2027-01-16', time)]);
    const moved = await move('2027-01-20', '11:00');
    seed([row(S1, '2027-01-16', time)]);
    const cancelled = await cancel();
    expect([moved.status, cancelled.status]).toEqual([expected, expected]);
    if (expected === 409) expect([moved.body.code, cancelled.body.code]).toEqual(['WITHIN_24H', 'WITHIN_24H']);
  });

  it.each(['00:10', '09:30', '23:50'])('at %s: a time that has passed is refused, one an hour ahead is not', async (now) => {
    jest.setSystemTime(ist('2027-01-14', now));
    const [h] = now.split(':').map(Number);
    seed([row(S1, '2027-01-20', '10:00')]);
    const passed = await move('2027-01-14', `${String(h).padStart(2, '0')}:00`);
    expect([passed.status, passed.body.message]).toEqual([400, 'New session date and time must be in the future']);
    if (now === '23:50') return;
    const ahead = await move('2027-01-14', `${String(h + 1 + (now.endsWith('30') ? 1 : 0)).padStart(2, '0')}:00`);
    expect(ahead.status).toBe(200);
  });

  it.each([['21 hours', 21 * HOUR, true], ['exactly 24 hours', 24 * HOUR, false]])('an assessment %s ahead: approval needed: %s', async (_n, lead, asks) => {
    for (const time of ['00:10', '23:50']) {
      jest.setSystemTime(ist('2027-01-16', time) - lead);
      seed([], { assessment_sessions: [{ id: id(1300), client_id: IDS.client, psychologist_id: IDS.therapist, assessment_id: id(1301), status: 'booked', scheduled_date: '2027-01-16', scheduled_time: `${time}:00`, reschedule_count: 0 }] });
      // eslint-disable-next-line no-await-in-loop
      const res = await as(request(app).put(`/api/clients/assessments/sessions/${id(1300)}/reschedule`)).send({ new_date: '2027-01-20', new_time: '11:00:00', psychologist_id: IDS.therapist });
      expect(res.status).toBe(200);
      expect([time, fake.rows('assessment_sessions')[0].scheduled_date]).toEqual([time, asks ? '2027-01-16' : '2027-01-20']);
    }
  });
});

describe(`a client's lists (process zone: ${ZONE})`, () => {
  const list = async (status) => (await as(request(app).get(`/api/clients/sessions?status=${status}&limit=50`))).body.data.sessions.map((s) => s.id);
  it('coming and waiting: to the minute, by each session\'s own length, in order of time', async () => {
    jest.setSystemTime(ist('2027-01-14', '00:10'));
    seed([
      row(id(1), '2027-01-14', '23:50'),
      row(id(2), '2027-01-13', '23:50'), // running since 20 minutes
      row(id(3), '2027-01-13', '23:10'), // over: 50 minutes until midnight
      row(id(4), '2027-01-13', '23:10', { package_id: id(1400) }), // a couple's: until 00:30
      row(id(5), '2027-01-13', '23:50', { package_id: id(1401) }), // 15 minutes: over at 00:05
      row(id(6), '2027-01-14', '00:40'),
      row(id(7), '2027-01-12', '10:00'),
    ], { packages: [{ id: id(1400), package_type: 'couple' }, { id: id(1401), package_type: 'psychiatry_15' }] });
    expect(await list('upcoming')).toEqual([4, 2, 6, 1].map(id));
    expect(await list('pending')).toEqual([5, 3, 7].map(id));
    expect(await list('booked')).toEqual([1, 6, 2, 5, 3, 4, 7].map(id));
  });
});

describe(`a therapist's free times beside Google events (process zone: ${ZONE})`, () => {
  const call = async (controller, req) => {
    let body;
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { body = b; return this; } };
    await controller.getAvailability({ user: { id: IDS.therapist, psychologist_id: IDS.therapist, role: 'psychologist' }, ...req }, res);
    return body;
  };
  it.each([
    ['the public calculation', () => require('../controllers/availabilityController')],
    ['the therapist\'s own page', () => require('../controllers/psychologistController')],
  ])('%s: an event from 10:00 to 11:00 in India takes 10:00, and the whole India day is asked for', async (_n, controller) => {
    jest.setSystemTime(ist('2027-01-14', '00:10'));
    seed([]);
    const { supabaseAdmin } = require('../config/supabase');
    await supabaseAdmin.from('psychologists').update({ google_calendar_credentials: { access_token: 'none' } }).eq('id', IDS.therapist);
    mockGoogle.getBusyTimeSlots.mockResolvedValue({ busySlots: [{ start: new Date(ist('2027-01-14', '10:00')), end: new Date(ist('2027-01-14', '11:00')), title: 'Out', eventId: 'ev1' }] });
    const body = await call(controller(), { query: { psychologist_id: IDS.therapist, start_date: '2027-01-14', end_date: '2027-01-14' } });
    const text = JSON.stringify(body);
    const [, from, to] = mockGoogle.getBusyTimeSlots.mock.calls.at(-1);
    expect([from.toISOString(), to.toISOString()]).toEqual(['2027-01-13T18:30:00.000Z', '2027-01-14T18:29:59.000Z']);
    const day = (body.data.availability || body.data).find((d) => d.date === '2027-01-14');
    expect(text).toContain('2027-01-14');
    // The therapist's own page is given "09:00", the public one "9:00 AM"
    const times = day.time_slots.map(require('../utils/dayHours').hourOf);
    expect(times).not.toContain('10:00');
    expect(times).toEqual(expect.arrayContaining(['09:00', '11:00', '04:00', '16:00']));
  });
});

describe('no code reads an India date and time in the server\'s own zone', () => {
  const ROOT = path.join(__dirname, '..');
  const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return files(path.join(dir, e.name));
    return e.name.endsWith('.js') ? [path.join(dir, e.name)] : [];
  });
  const RULES = [
    // new Date(`${date}T${time}`), dayjs(`${date} ${time}`): with no zone in the text, the server's is used.
    [/(?:new Date|dayjs)\(\s*`([^`]*\$\{[^`]*)`/g, (m) => !/(?:\+05:30|Z)$/.test(m[1])],
    [/(?:new Date|dayjs)\([^()`]*scheduled_date[^()`]*\+[^()]*\)/g, (m) => !/\+05:30|T00:00:00|Z'/.test(m[0])],
    // The clock on the server's wall.
    [/\.(?:setHours|setMinutes|getHours|getMinutes|toTimeString)\(/g, () => true],
  ];
  // None of these is a session's time, or it is read and written in the same zone.
  const ALLOWED = {
    'jobs/recoveryJob.js': 2, // "24 hours ago"
    'utils/helpers.js': 4, // getTimeSlots reads and prints one made-up day; formatTime takes a Date
    'utils/securityNotifications.js': 1, // the hour bucket of an alert
  };
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/(^|\s)\/\/.*$/gm, '$1')
    .replace(/\.setMinutes\([\w.]+\.getMinutes\(\) [+-]/g, ''); // so many minutes on or back: the same everywhere
  const readsIn = (src) => RULES.flatMap(([re, bad]) => [...strip(src).matchAll(re)].filter(bad).map((m) => m[0]));

  it('finds what this story removed', () => {
    ['dayjs(`${new_date} ${new_time}`, \'YYYY-MM-DD HH:mm:ss\').tz(\'Asia/Kolkata\')', 'new Date(`${date}T${time}`)', 'slotStart.setHours(9, 0, 0, 0)', 'new Date(s.scheduled_date + \'T\' + s.scheduled_time)']
      .forEach((line) => expect([line, readsIn(line).length]).toEqual([line, 1]));
    ['new Date(`${date}T${time}+05:30`)', 'dayjs(istWallTime(date, time))', '// new Date(`${date}T${time}`)'].forEach((line) => expect(readsIn(line)).toEqual([]));
  });
  it('and finds nothing now', () => {
    const found = Object.fromEntries(['controllers', 'services', 'utils', 'jobs', 'routes', 'middleware', 'analytics'].flatMap(files)
      .map((f) => [f, readsIn(fs.readFileSync(path.join(ROOT, f), 'utf8'))])
      .filter(([f, hits]) => hits.length !== (ALLOWED[f] || 0)));
    expect(found).toEqual({});
  });
});
