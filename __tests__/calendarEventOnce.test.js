/**
 * Story 7.3, criterion 3: a repeat finds the first calendar event, for a therapist with a Google
 * connection of their own, for the company's account and for the service account. Google is played
 * here: like the real one it takes an id once, also when that event was deleted since.
 */
const mockEvents = new Map(); // `account|id` -> event
const mockPlan = []; // what the next inserts do: an error to throw, before ('no') or after ('lost') the event is there
const mockClients = []; // the time limit each Google client got
let mockTokens = {}; // what a refresh answers
const mockFail = (status, message = 'x') => Object.assign(new Error(message), status ? { code: status, response: { status } } : { code: 'ECONNRESET' });
jest.mock('googleapis', () => {
  class OAuth2 {
    constructor(o) { mockClients.push(o?.transporterOptions?.timeout); }
    setCredentials(c) { this.who = c.access_token || c.refresh_token; this.credentials = c; }
    async getAccessToken() { if (mockTokens.fail) throw mockTokens.fail; return { token: 'company' }; }
    async refreshAccessToken() { if (mockTokens.fail) throw mockTokens.fail; return { credentials: { access_token: 'company' } }; }
  }
  class JWT { constructor(o) { mockClients.push(o?.transporterOptions?.timeout); this.who = 'service'; } async authorize() { return {}; } }
  return { google: {
    auth: { OAuth2, JWT },
    calendar: ({ auth }) => ({ events: {
      insert: async (p) => {
        const event = p.requestBody || p.resource;
        const plan = mockPlan.shift();
        if (plan?.no) throw plan.no;
        if (plan?.silent) { plan.silent(() => mockEvents.set(`${auth.who}|${event.id}`, { ...event, status: 'confirmed', hangoutLink: 'https://meet.example.test/late' })); await new Promise(() => {}); }
        const key = `${auth.who}|${event.id}`;
        if (mockEvents.has(key)) throw mockFail(409);
        mockEvents.set(key, { ...event, status: 'confirmed', hangoutLink: `https://meet.example.test/${mockEvents.size + 1}` });
        if (plan?.lost) throw plan.lost;
        return { data: mockEvents.get(key) };
      },
      get: async ({ eventId }) => {
        const found = mockEvents.get(`${auth.who}|${eventId}`);
        if (!found) throw mockFail(404);
        return { data: found };
      },
    } }),
  } };
});
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

require('./support/journeyApp.cjs').setTestEnv();
Object.assign(process.env, { GOOGLE_CLIENT_ID: 'made-up', GOOGLE_CLIENT_SECRET: 'made-up', GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'robot@example.test', private_key: 'made-up' }) });
const meet = require('../utils/meetLinkService');
const { eventIdOf } = require('../utils/calendarEventId');

const SESSION = { id: 's-501', psychologist_id: 't-1', scheduled_date: '2027-01-12', scheduled_time: '16:00:00' };
const about = (session = SESSION) => ({ startDate: session.scheduled_date, startTime: session.scheduled_time, endTime: '16:50:00', eventId: eventIdOf(session) });
const OWN = { access_token: 'own', refresh_token: 'r', expiry_date: Date.now() + 36e5 };

beforeEach(() => {
  mockEvents.clear(); mockPlan.length = 0; mockTokens = {};
  ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  meet.oauthTokens = null;
  jest.spyOn(meet, 'ensureTokensLoaded').mockImplementation(async () => {});
});
afterEach(() => jest.restoreAllMocks());

const company = () => { meet.oauthTokens = { accessToken: 'company', refreshToken: 'r', expiryDate: Date.now() + 36e5 }; };

describe.each([
  ['the therapist\'s own Google', 'own', () => {}, OWN],
  ['the company\'s account', 'company', company, null],
  ['the service account', 'service', () => {}, null],
])('%s', (_, account, connect, auth) => {
  beforeEach(connect);

  it('made twice: one event, the same link', async () => {
    const first = await meet.generateSessionMeetLink(about(), auth);
    const again = await meet.generateSessionMeetLink(about(), auth);
    expect(first).toMatchObject({ success: true, meetLink: 'https://meet.example.test/1', eventId: eventIdOf(SESSION) });
    expect(again).toMatchObject({ success: true, meetLink: first.meetLink, eventId: first.eventId });
    expect([...mockEvents.keys()]).toEqual([`${account}|${eventIdOf(SESSION)}`]);
  });

  it('made, and the answer lost: unclear, no second event anywhere, and the next try has its link', async () => {
    mockPlan.push({ lost: mockFail(0) });
    expect(await meet.generateSessionMeetLink(about(), auth)).toMatchObject({ success: false, unclear: true });
    expect(await meet.generateSessionMeetLink(about(), auth)).toMatchObject({ success: true, meetLink: 'https://meet.example.test/1' });
    expect(mockEvents.size).toBe(1);
  });

  it('Google never answers: unclear within the time a program has a booking, and the event it made after all is found', async () => {
    const { LEASE_S } = require('../services/sessionWork');
    let made;
    mockPlan.push({ silent: (later) => { made = later; } });
    const real = global.setTimeout;
    const waits = [];
    jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...a) => { waits.push(ms); return real(fn, ms > 1000 ? 5 : ms, ...a); });
    mockClients.length = 0;
    expect(await meet.generateSessionMeetLink(about(), auth)).toMatchObject({ success: false, unclear: true });
    expect(Math.max(...waits)).toBeLessThan(LEASE_S * 1000);
    expect(mockClients.length).toBeGreaterThan(0);
    mockClients.forEach((ms) => expect(ms).toBeLessThanOrEqual(30e3)); // each call ends by itself too
    made();
    expect(await meet.generateSessionMeetLink(about(), auth)).toMatchObject({ success: true, meetLink: 'https://meet.example.test/late' });
    expect(mockEvents.size).toBe(1);
  });

  it('the first event was deleted: a new one, with an id of its own', async () => {
    const first = await meet.generateSessionMeetLink(about(), auth);
    mockEvents.get(`${account}|${first.eventId}`).status = 'cancelled';
    const next = await meet.generateSessionMeetLink(about(), auth);
    expect([next.success, next.eventId]).toEqual([true, `${first.eventId}1`]);
    expect((await meet.generateSessionMeetLink(about(), auth)).eventId).toBe(next.eventId);
  });

  it.each([500, 503, 429])('Google answers %s: unclear, and no other account is tried', async (status) => {
    mockPlan.push({ no: mockFail(status) });
    expect(await meet.generateSessionMeetLink(about(), auth)).toMatchObject({ success: false, unclear: true });
    expect(mockEvents.size).toBe(0);
  });
});

it('Google refuses the therapist\'s login: the service account makes it, as before', async () => {
  mockPlan.push({ no: mockFail(403) });
  await meet.generateSessionMeetLink(about(), OWN);
  expect([...mockEvents.keys()]).toEqual([`service|${eventIdOf(SESSION)}`]);
});

it.each([[mockFail(0), true, 0], [mockFail(400, 'invalid_grant'), false, 1]])('the company\'s login cannot be renewed (%s): unclear is %s', async (fail, unclear, made) => {
  meet.oauthTokens = { accessToken: 'old', refreshToken: 'r', expiryDate: Date.now() - 1 };
  mockTokens = { fail };
  const out = await meet.generateSessionMeetLink(about(), null);
  expect([Boolean(out.unclear), mockEvents.size]).toEqual([unclear, made]);
});

it('the id belongs to one session, therapist and time, in Google\'s letters', () => {
  const ids = [SESSION, { ...SESSION, id: 's-502' }, { ...SESSION, psychologist_id: 't-2' }, { ...SESSION, scheduled_date: '2027-01-13' }, { ...SESSION, scheduled_time: '17:00' }].map(eventIdOf);
  expect(new Set(ids).size).toBe(5);
  ids.forEach((id) => expect(id).toMatch(/^[a-v0-9]{5,1024}$/));
  expect(eventIdOf({ ...SESSION, scheduled_time: '16:00' })).toBe(ids[0]);
});

it('without an id each call makes an event, as before', async () => {
  const { eventId, ...none } = about();
  mockPlan.push({});
  expect((await meet.generateSessionMeetLink(none, OWN)).success).toBe(true);
  expect(eventId).toBeTruthy();
});
