/**
 * Story 7.3: a session that is deleted, or an assessment that is moved, leaves no old entry in Google
 * Calendar, and an entry the therapist made or changed is never touched. Over HTTP; Google is played
 * here, one calendar per account; made-up people.
 */
const mockCalendars = new Map(); // `account|id` -> event
let mockSilent = false;
const mockAsked = [];
const mockFail = (status) => Object.assign(new Error('x'), status ? { code: status, response: { status } } : { code: 'ETIMEDOUT' });
jest.mock('googleapis', () => {
  class OAuth2 { setCredentials(c) { this.credentials = c; } async getAccessToken() { return { token: this.credentials.access_token }; } }
  const at = (auth, id) => { const e = mockCalendars.get(`${auth.credentials.access_token}|${id}`); if (mockSilent) throw mockFail(0); if (!e) throw mockFail(404); return e; };
  return { google: { auth: { OAuth2, JWT: class {} }, calendar: ({ auth }) => ({ events: {
    get: async ({ eventId }) => ({ data: at(auth, eventId) }),
    patch: async (p) => { mockAsked.push(['patch', p.sendUpdates]); return { data: Object.assign(at(auth, p.eventId), p.requestBody) }; },
    delete: async (p) => { mockAsked.push(['delete', p.sendUpdates]); at(auth, p.eventId); mockCalendars.delete(`${auth.credentials.access_token}|${p.eventId}`); return {}; },
  } }) } };
});
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));

const path = require('path');
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
const fake = require('./support/fakeSupabase.cjs');
const { eventIdOf } = require('../utils/calendarEventId');
const meet = require('../utils/meetLinkService');

const { IDS } = journey;
['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
const app = journey.buildApp({
  '/api/admin': require('../routes/admin'), '/api/psychologists': require('../routes/psychologists'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
const id = (n) => `0e2e0000-0000-4000-8000-0000000073${String(n).padStart(2, '0')}`;
const [S, A, N, ADMIN] = [id(1), id(2), id(3), id(4)];
const DAY = journey.istDate(6);
const NEW = journey.istDate(8);
let asked = 0;
const as = (who, role, r) => { asked += 1; return r.set('Authorization', `Bearer ${journey.tokenFor(who, role)}`).set('X-Forwarded-For', `10.3.0.${asked}`); };
const settle = async () => { for (let i = 0; i < 15; i += 1) await journey.settle(); };

const TITLE = 'Koott - Meera Test with Anil Test';
const FIRST = 'Online therapy session between Meera Test and Anil Test.';
const PHONE = 'Client phone: +910000000001';
const seed = (more = {}) => {
  const people = journey.seedPeople();
  const [client, therapist] = [people.clients.find((c) => c.id === IDS.client), people.psychologists.find((p) => p.id === IDS.therapist)];
  Object.assign(client, { first_name: 'Meera', last_name: 'Test', phone_number: '+910000000001', emergency_contact: '+910000000002', email: 'meera@e2e.test' });
  Object.assign(therapist, { first_name: 'Dr. Anil', last_name: 'Test', email: 'anil@e2e.test' });
  fake.reset({
    ...people,
    users: [...people.users, { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true }],
    psychologists: people.psychologists.map((p) => ({ ...p, google_calendar_credentials: { access_token: 'own', refresh_token: 'r', expiry_date: Date.now() + 36e5 } })),
    assessments: [{ id: id(5), hero_title: 'ADHD' }],
    teams: [{ id: id(9), name: 'Operations' }], tasks: [], packages: [], payments: [], refund_requests: [], client_packages: [], slot_locks: [], availability: [],
    sessions: [{ id: S, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'booked', session_type: 'Individual Session', scheduled_date: DAY, scheduled_time: '10:00:00', google_calendar_event_id: 'old1', created_at: '2026-12-01T00:00:00Z', ...more }],
    assessment_sessions: [{ id: A, client_id: IDS.client, psychologist_id: IDS.therapist, assessment_id: id(5), status: 'booked', scheduled_date: DAY, scheduled_time: '10:00:00', reschedule_count: 0, google_calendar_event_id: 'as1', google_meet_link: 'https://meet.example.test/a' }],
    notifications: [{ id: N, type: 'assessment_reschedule_request', assessment_session_id: A, psychologist_id: IDS.therapist, is_read: false, metadata: { new_date: NEW, new_time: '15:00' } }],
  });
};
const entry = (more) => ({ id: 'old1', status: 'confirmed', summary: TITLE, description: `${FIRST}\n${PHONE}`, organizer: { email: 'own@e2e.test', self: true }, hangoutLink: 'https://meet.example.test/a', start: { dateTime: `${DAY}T10:00:00+05:30` }, end: { dateTime: `${DAY}T10:50:00+05:30` }, ...more });
const assessment = (more) => entry({ id: 'as1', summary: 'ADHD - Meera Test', description: 'Assessment session for Meera Test with Dr. Anil Test.', ...more });
const put = (account, event) => mockCalendars.set(`${account}|${event.id}`, event);

const WAYS = {
  'deleted by staff': { make: entry, on: 'own', go: () => as(ADMIN, 'admin', request(app).delete(`/api/admin/sessions/${S}`)) },
  'deleted by its therapist': { make: entry, on: 'own', go: () => as(IDS.therapist, 'psychologist', request(app).delete(`/api/psychologists/sessions/${S}`)) },
  'an assessment moved': { make: assessment, on: 'company', moves: '11:00:00', go: () => as(IDS.user, 'client', request(app).put(`/api/clients/assessments/sessions/${A}/reschedule`)).send({ new_date: NEW, new_time: '11:00:00', psychologist_id: IDS.therapist }) },
  'an assessment moved by approval': { make: assessment, on: 'company', moves: '15:00:00', go: () => as(ADMIN, 'admin', request(app).put(`/api/admin/reschedule-requests/assessment/${N}/approve`)).send({}) },
};
const saved = (way) => (way.moves ? fake.rows('assessment_sessions')[0].scheduled_time.slice(0, 5) === way.moves.slice(0, 5) : !fake.rows('sessions').length);
const tasks = () => fake.rows('tasks').filter((t) => String(t.auto_key).startsWith('calendar_entry_left:'));

beforeEach(() => {
  mockCalendars.clear(); mockAsked.length = 0; mockSilent = false;
  seed();
  meet.oauthTokens = { accessToken: 'company', refreshToken: 'r', expiryDate: Date.now() + 36e5 };
  meet.tokensLoaded = true;
});

describe.each(Object.entries(WAYS))('%s', (_n, way) => {
  const run = async () => { const res = await way.go(); await settle(); expect([res.status, saved(way)]).toEqual([200, true]); };

  it('koott-b\'s own entry is gone from the old time, and Google tells nobody', async () => {
    put(way.on, way.make());
    await run();
    if (way.moves) {
      expect([...mockCalendars.values()]).toEqual([expect.objectContaining({ start: expect.objectContaining({ dateTime: `${NEW}T${way.moves}+05:30` }), summary: 'ADHD - Meera Test', hangoutLink: 'https://meet.example.test/a' })]);
    } else expect(mockCalendars.size).toBe(0);
    expect(mockAsked).toEqual([[way.moves ? 'patch' : 'delete', 'none']]);
    expect(tasks()).toEqual([]);
  });

  it.each([
    ['made it: another title', { summary: 'Koott team lunch' }],
    ['moved it', { start: { dateTime: `${DAY}T09:00:00+05:30` } }],
    ['made it longer', { end: { dateTime: `${DAY}T12:00:00+05:30` } }],
    ['wrote below the text', (own) => ({ description: `${own}\nBring the report` })],
    ['wrote behind the text, on the same line', (own) => ({ description: `${own} - prefers to be called Mia` })],
    ['wrote a sentence behind the first one', (own) => ({ description: own.replace('Test.', 'Test. Talk about the school first.') })],
    ['wrote into it, kept as HTML', (own) => ({ description: `${own.replace('\n', '<br>')}<br>Talk about the school first.` })],
    ['emptied it', { description: '' }],
    ['made it repeat every week', { recurrence: ['RRULE:FREQ=WEEKLY'] }],
    ['put it into a series', { recurringEventId: 'series1' }],
    ['invited somebody else', { attendees: [{ email: 'meera@e2e.test' }, { email: 'supervisor@e2e.test' }] }],
    ['added a file', { attachments: [{ title: 'x' }] }],
    ['gave it a place', { location: 'Room 2' }],
  ])('the therapist %s: it stays as it is, and a person is told', async (_w, change) => {
    const theirs = way.make(typeof change === 'function' ? change(way.make().description) : change);
    put(way.on, { ...theirs });
    await run();
    expect([[...mockCalendars.values()], mockAsked]).toEqual([[theirs], []]);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0].details).not.toMatch(/Meera/);
  });

  it.each([
    ['another colour, or a reminder of the therapist\'s own', { colorId: '4', reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 5 }] } }],
    ['the guests koott-b invited', { attendees: [{ email: 'Meera@e2e.test' }, { email: 'anil@e2e.test' }, { email: 'own@e2e.test', self: true }] }],
    ['the text as HTML', (own) => ({ description: `<p>${own.replace('\n', '</p><p>')}</p>` })],
    ['the lines of the service account', (own) => ({ description: `${own}\n\nAttendees: see guest list in calendar.\n\nJoin via the Google Meet link above.` })],
    ['its time in UTC', { start: { dateTime: `${DAY}T04:30:00Z` }, end: { dateTime: `${DAY}T05:20:00Z` } }],
  ])('%s: still koott-b\'s own', async (_w, change) => {
    put(way.on, way.make(typeof change === 'function' ? change(way.make().description) : change));
    await run();
    expect([mockAsked.length, tasks()]).toEqual([1, []]);
  });

  it('Google gives no answer: the change stands, and a person is told, once', async () => {
    put(way.on, way.make());
    mockSilent = true;
    await run();
    expect([mockCalendars.size, tasks().length]).toEqual([1, 1]);
  });

  it('somebody removed it before: nobody is told', async () => {
    await run();
    expect(tasks()).toEqual([]);
  });
});

describe('the entry is on the company\'s account, and the therapist connected theirs later', () => {
  const guests = { organizer: { email: 'company@e2e.test' }, attendees: [{ email: 'anil@e2e.test', self: true }] };
  it.each([['has no copy', false], ['has a copy as a guest', true]])('the therapist %s: it goes from the company\'s account', async (_n, copy) => {
    put('company', entry());
    if (copy) put('own', entry(guests));
    await WAYS['deleted by staff'].go(); await settle();
    expect([[...mockCalendars.keys()], tasks()]).toEqual([copy ? ['own|old1'] : [], []]); // Google itself takes the copy along
  });

  it('nobody koott-b knows owns it: the copy stays, and a person is told', async () => {
    put('own', entry(guests));
    await WAYS['deleted by staff'].go(); await settle();
    expect([mockAsked, tasks().length]).toEqual([[], 1]);
  });

  it('the company\'s one was changed: it stays, and a person is told', async () => {
    put('company', entry({ location: 'Room 2' })); put('own', entry(guests));
    await WAYS['deleted by staff'].go(); await settle();
    expect([mockAsked, tasks().length]).toEqual([[], 1]);
  });
});

describe('two bookings with one entry', () => {
  const other = (more) => ({ id: id(20), status: 'booked', google_calendar_event_id: 'x1,old1,as1', ...more });
  it.each([['sessions'], ['assessment_sessions']])('another one in %s is still on: the entry stays, and nobody has to look', async (table) => {
    fake.table(table).push(other());
    put('own', entry());
    await WAYS['deleted by staff'].go(); await settle();
    expect([mockCalendars.size, mockAsked, tasks()]).toEqual([1, [], []]);
  });

  it.each([['cancelled', { status: 'cancelled' }], ['of another entry with a longer id', { google_calendar_event_id: 'old12' }]])('the other one is %s: the entry goes', async (_n, more) => {
    fake.table('sessions').push(other(more));
    put('own', entry());
    await WAYS['deleted by staff'].go(); await settle();
    expect(mockCalendars.size).toBe(0);
  });

  it('an assessment is moved: the entry stays for the other one, and a person is told', async () => {
    fake.table('sessions').push(other());
    put('company', assessment());
    await WAYS['an assessment moved'].go(); await settle();
    expect([mockAsked, tasks().length]).toEqual([[], 1]);
  });

  it('it cannot be read who uses it: the entry stays, and a person is told', async () => {
    const { removeEntryOf } = require('../utils/calendarEntry');
    put('own', entry());
    fake.failNext('assessment_sessions', 'select', { code: '08006', message: 'x' });
    await removeEntryOf({ ...fake.rows('sessions')[0] });
    expect([mockAsked, tasks().length]).toEqual([[], 1]);
  });
});

describe('koott-b\'s own id, not saved yet', () => {
  const old = 'Online therapy session between Earlier Name and Anil Test.\nClient phone: +910000000001';
  it.each([
    ['as made', {}, true], ['with the client\'s name of that day', { summary: 'Koott - Earlier Name with Anil Test', description: old }, true],
    ['another name in the title than in the text', { summary: 'Koott - Earlier Name with Anil Test' }, false],
    ['"Lunch - with my sister"', { summary: 'Lunch - with my sister' }, false],
    ['"Koott - lunch with my sister"', { summary: 'Koott - lunch with my sister' }, false],
    ['"Koott team lunch"', { summary: 'Koott team lunch' }, false],
  ])('%s', async (_n, more, goes) => {
    seed({ google_calendar_event_id: null });
    put('own', entry({ id: eventIdOf(fake.rows('sessions')[0]), ...more }));
    await WAYS['deleted by staff'].go(); await settle();
    expect([mockCalendars.size, tasks()]).toEqual([goes ? 0 : 1, []]);
  });
});

it.each([
  ['the client\'s, on a website booking', { emergency_contact: null }, '+910000000002'], ['its own', { emergency_contact: '+910000000003' }, '+910000000003'],
])('an entry with an emergency contact: %s', async (_n, more, number) => {
  seed(more);
  put('own', entry({ description: `${FIRST}\n${PHONE}\nEmergency Contact Number : ${number}` }));
  await WAYS['deleted by staff'].go(); await settle();
  expect([mockCalendars.size, tasks()]).toEqual([0, []]);
});

it('a session that is over: no task for an entry that stays', async () => {
  seed({ scheduled_date: journey.istDate(-3) });
  put('own', entry());
  await WAYS['deleted by staff'].go(); await settle();
  expect([mockCalendars.size, tasks()]).toEqual([1, []]);
});

it.each([
  ['the entry is still at the first time', DAY, '10:00'], ['the other move took it along already', NEW, '11:00'],
])('an assessment moved twice within seconds, the first one late: %s', async (_n, day, time) => {
  const { moveAssessmentEntry } = require('../utils/calendarEntry');
  const first = { ...fake.rows('assessment_sessions')[0] };
  Object.assign(fake.table('assessment_sessions')[0], { scheduled_date: NEW, scheduled_time: '11:00:00' }); // where the second move put it
  put('company', assessment({ start: { dateTime: `${day}T${time}:00+05:30` }, end: { dateTime: `${day}T${time.slice(0, 2)}:50:00+05:30` } }));
  await moveAssessmentEntry(first, { ...first, scheduled_time: '18:00:00' });
  expect([[...mockCalendars.values()][0].start.dateTime, tasks()]).toEqual([`${NEW}T11:00:00+05:30`, []]);
});

it('an assessment moved away and back within seconds keeps its entry', async () => {
  const { moveAssessmentEntry } = require('../utils/calendarEntry');
  const first = { ...fake.rows('assessment_sessions')[0] };
  put('company', assessment());
  await moveAssessmentEntry(first, { ...first, scheduled_time: '18:00:00' });
  expect([[...mockCalendars.values()][0].start.dateTime, mockAsked, tasks()]).toEqual([`${DAY}T10:00:00+05:30`, [], []]);
});

it('an assessment moved to another therapist, then moved again: the entry names the present one each time', async () => {
  const { moveAssessmentEntry } = require('../utils/calendarEntry');
  fake.table('psychologists').push({ id: id(30), first_name: 'Bina', last_name: 'Test' });
  put('company', assessment());
  for (const to of [{ psychologist_id: id(30), scheduled_time: '15:00:00' }, { scheduled_time: '17:00:00' }]) {
    const row = fake.table('assessment_sessions')[0];
    const before = { ...row };
    Object.assign(row, to);
    await moveAssessmentEntry(before, { ...row });
  }
  expect([...mockCalendars.values()]).toEqual([expect.objectContaining({ description: 'Assessment session for Meera Test with Bina Test.', start: expect.objectContaining({ dateTime: `${DAY}T17:00:00+05:30` }) })]);
  expect(tasks()).toEqual([]);
});

describe('a client\'s move keeps its link: the entry goes along', () => {
  const { moveSessionEntry } = require('../utils/calendarEntry');
  const FROM = [{ scheduled_date: DAY, scheduled_time: '10:00', psychologist_id: IDS.therapist }];
  const own = () => eventIdOf(fake.rows('sessions')[0]);
  const go = () => moveSessionEntry(fake.rows('sessions')[0], FROM);
  const starts = (key) => mockCalendars.get(key)?.start.dateTime;
  beforeEach(() => Object.assign(fake.table('sessions')[0], { scheduled_date: NEW, scheduled_time: '15:00:00', status: 'rescheduled' }));

  it.each(['own', 'company'])('on the account %s: moved, same link, nobody gets a message; asked again, nothing', async (account) => {
    put(account, entry());
    if (account === 'company') put('own', entry({ organizer: { email: 'company@e2e.test' } })); // the therapist's copy
    expect([await go(), await go()]).toEqual(['moved', 'moved']);
    expect(mockCalendars.get(`${account}|old1`)).toMatchObject({ hangoutLink: 'https://meet.example.test/a', start: { dateTime: `${NEW}T15:00:00+05:30` } });
    expect(mockAsked).toEqual([['patch', 'none']]);
  });

  it('the one made for the new time meanwhile goes first', async () => {
    put('own', entry());
    put('own', entry({ id: own(), start: { dateTime: `${NEW}T15:00:00+05:30` }, end: { dateTime: `${NEW}T15:50:00+05:30` }, hangoutLink: 'https://meet.example.test/b' }));
    expect(await go()).toBe('moved');
    expect([...mockCalendars.keys()]).toEqual(['own|old1']);
  });

  it.each([
    ['the therapist changed it', () => put('own', entry({ description: 'Mine' })), 'changed'],
    ['it is at a time koott-b does not know', () => put('own', entry({ start: { dateTime: `${DAY}T09:00:00+05:30` } })), 'changed'],
    ['it is gone', () => {}, 'changed'],
    ['another booking has it', () => { put('own', entry()); fake.table('sessions').push({ ...fake.rows('sessions')[0], id: id(8) }); }, 'changed'],
    ['Google gives no answer', () => { put('own', entry()); mockSilent = true; }, 'no answer'],
  ])('%s: it stays as it is', async (_what, happens, how) => {
    happens();
    const before = JSON.stringify([...mockCalendars]);
    expect(await go()).toBe(how);
    expect([JSON.stringify([...mockCalendars]), mockAsked]).toEqual([before, []]);
  });

  it('the session was changed at the last moment: the entry stays', async () => {
    put('own', entry());
    const seen = fake.rows('sessions')[0];
    fake.table('sessions')[0].scheduled_time = '17:00:00';
    expect(await moveSessionEntry(seen, FROM)).toBe('no answer');
    expect(starts('own|old1')).toBe(`${DAY}T10:00:00+05:30`);
  });
});
