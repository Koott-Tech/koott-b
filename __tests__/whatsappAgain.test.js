/**
 * Story 7.3, criterion 10: staff send the WhatsApp message of a session once more. Over HTTP with the real
 * routes and rights; Interakt is a socket on this machine that counts.
 *
 * Written down before the first run:
 *   without `sure`            the question, and nothing goes out
 *   one yes, however often    one message, one line in the audit log
 *   asked again, another yes  one more
 *   two people at once        one message: both saw the same last one
 *   a message since the question    the question again, and nothing goes out
 *   on its way, at work, cancelled, begun, no number     nothing goes out
 *   others than Operations and admins                    refused
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockAudit = jest.fn(async () => {});
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: (...a) => mockAudit(...a) }));
let mockGate = null; // holds every call after it read the session
jest.mock('../services/staffBookingWork', () => {
  const real = jest.requireActual('../services/staffBookingWork');
  return { ...real, readSessions: async (...a) => { const out = await real.readSessions(...a); if (mockGate) await mockGate(); return out; } };
});
jest.mock('razorpay', () => jest.fn(() => ({})));
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
Object.assign(process.env, { INTERAKT_API_KEY: 'made-up-key' });
const fake = require('./support/fakeSupabase.cjs');
const { interaktWire, INDIA } = require('./support/interaktWire.cjs');
const { findHalfDone } = require('../services/halfDoneBookings');

const { IDS } = journey;
const app = journey.buildApp({ '/api/admin': require('../routes/admin') });
const id = (n) => `0e2e0000-0000-4000-8000-0000000075${String(n).padStart(2, '0')}`;
const [S, ADMIN, HR] = [1, 2, 3].map(id);
let wire;
let asked = 0;
const press = (body, { role = 'operations', who = IDS.ops, session = S } = {}) => {
  asked += 1;
  return request(app).post(`/api/admin/sessions/${session}/whatsapp-again`).set('Authorization', `Bearer ${journey.tokenFor(who, role)}`).set('X-Forwarded-For', `10.4.0.${asked}`).send(body);
};
const question = async (to = 'client') => (await press({ to })).body.seen;
const yes = async (to = 'client', seen = null, who = {}) => press({ to, sure: true, seen: seen || await question(to) }, who);
const said = (r) => [r.status, r.body.code];
const bodies = () => wire.requests.map((r) => r.slice(r.indexOf('\r\n\r\n') + 4));
const session = () => fake.rows('sessions')[0];
const line = (more) => fake.table('whatsapp_messages').push({ id: id(50), event: 'e', message_type: 'BOOKING_CONFIRMATION', subject: `session:${S}`, recipient: 'client', state: 'accepted', created_at: new Date(Date.now() - 6e5).toISOString(), last_try_at: new Date().toISOString(), ...more });

beforeAll(async () => { wire = await interaktWire(); });
afterAll(() => wire.close());
beforeEach(() => {
  const people = journey.seedPeople();
  fake.reset({
    ...people,
    clients: people.clients.map((c) => ({ ...c, phone_number: INDIA })), psychologists: people.psychologists.map((p) => ({ ...p, phone: INDIA })),
    users: [...people.users, { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true }, { id: HR, email: 'hr@e2e.test', role: 'hr', is_active: true }],
    teams: [{ id: id(9), name: 'Operations' }], tasks: [], payments: [], packages: [], session_work: [], whatsapp_messages: [],
    sessions: [{ id: S, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'booked', session_type: 'individual', scheduled_date: journey.istDate(5), scheduled_time: '10:00:00', google_calendar_event_id: 'e', google_meet_link: 'https://meet.google.com/abc-defg-hij', whatsapp_error: 'client: not known, it may have arrived; therapist: not sent (x)', created_at: '2026-12-01T00:00:00Z' }],
  });
  wire.requests.length = 0;
  wire.answer = () => ({ status: 200, body: '{"result":true,"id":"m-1"}' });
  mockAudit.mockClear();
  ['log', 'info', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

it.each([
  ['not_known', 'The last one may have arrived: nobody knows.'], ['accepted', 'WhatsApp took the last one, so it has probably arrived.'],
  ['refused', 'The last one was not taken.'], ['off', 'The last one was not sent.'], [null, 'koott-b does not know whether one was sent before.'],
])('without a yes nothing goes out, and the answer is the question (%s)', async (state, words) => {
  if (state) line({ state });
  for (const sure of [undefined, false, 'yes']) {
    const r = await press({ to: 'client', sure });
    expect([...said(r), r.body.seen]).toEqual([409, 'ASK_FIRST', state ? `${id(50)}.${state}` : 'none']);
    expect(r.body.message).toBe(`${words} If you send it again, the client may get it twice. Please ask them first if you can. Send it again?`);
  }
  expect([wire.requests.length, mockAudit.mock.calls.length]).toEqual([0, 0]);
});

it('one yes is one message, however often it comes; asked again, another yes is one more', async () => {
  line({ state: 'not_known' });
  const seen = await question();
  const first = await yes('client', seen);
  expect([first.status, first.body]).toEqual([200, expect.objectContaining({ success: true, message: 'WhatsApp took the message.', data: { to: 'client', result: 'sent', repeated: false } })]);
  for (let i = 0; i < 2; i += 1) expect((await yes('client', seen)).body.data.repeated).toBe(true);
  expect(wire.requests).toHaveLength(1);
  expect(mockAudit.mock.calls.map((c) => c.slice(1))).toEqual([['WHATSAPP_SENT_AGAIN', 'session', S, { to: 'client', seen, result: 'sent' }]]);
  expect(session()).toMatchObject({ whatsapp_error: 'therapist: not sent (x)', whatsapp_sent_at: expect.any(String) });
  await yes();
  await yes('therapist');
  expect([wire.requests.length, session().whatsapp_error]).toEqual([3, null]);
});

it('two people were asked at the same moment, and both say yes: one message', async () => {
  line({ state: 'not_known' });
  wire.answer = () => new Promise((r) => { setTimeout(() => r({ status: 200, body: '{"result":true,"id":"m-1"}' }), 200); });
  const [mine, theirs] = [await question(), await question()];
  const both = await Promise.all([yes('client', mine), yes('client', theirs, { who: ADMIN, role: 'admin' })]);
  expect(wire.requests).toHaveLength(1);
  expect(both.map((r) => r.body.code || r.status).sort()).toEqual([200, 'STILL_GOING']);
  expect((await yes('client', theirs)).body.data.repeated).toBe(true);
});

it.each([
  ['another message went', () => line({ id: id(51), created_at: new Date().toISOString() })],
  ['the last one was taken after all', () => { fake.table('whatsapp_messages')[0].state = 'accepted'; }],
])('since the question %s: the question again, and nothing goes out', async (_what, change) => {
  line({ state: 'refused' });
  const seen = await question();
  change();
  const r = await yes('client', seen);
  expect(said(r)).toEqual([409, 'ASK_FIRST']);
  expect([r.body.seen === seen, wire.requests.length]).toEqual([false, 0]);
  expect((await yes('client', r.body.seen)).status).toBe(200);
});

it('a double click: one message', async () => {
  wire.answer = () => new Promise((r) => { setTimeout(() => r({ status: 200, body: '{"result":true,"id":"m-1"}' }), 300); });
  const all = await Promise.all([1, 2, 3, 4].map(() => yes('client', 'none')));
  expect(wire.requests).toHaveLength(1);
  expect(all.map((r) => r.body.code || r.status).sort()).toEqual([200, 'STILL_GOING', 'STILL_GOING', 'STILL_GOING']);
  expect(mockAudit).toHaveBeenCalledTimes(1);
});

it('a double click whose first message is taken just before the second one looks: "sent", not "nobody knows"', async () => {
  const { supabaseAdmin } = require('../config/supabase');
  const real = supabaseAdmin.from.bind(supabaseAdmin);
  const own = `session:${S}/again/client/none`;
  jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
    const q = real(name);
    if (name !== 'whatsapp_messages') return q;
    const insert = q.insert.bind(q);
    q.insert = (row) => { line({ event: own, state: 'sending' }); return insert(row); }; // the first click is ahead
    const select = q.select.bind(q);
    q.select = (columns) => { if (columns === 'id, state') fake.table('whatsapp_messages')[0].state = 'accepted'; return select(columns); };
    return q;
  });
  const r = await yes('client', 'none');
  expect([r.status, r.body.data, wire.requests.length]).toEqual([200, { to: 'client', result: 'sent', repeated: true }, 0]);
});

it('it says the new time when the last message was about a move', async () => {
  await yes();
  line({ event: 'moved', message_type: 'RESCHEDULED', state: 'not_known', created_at: new Date(Date.now() + 1000).toISOString() });
  await yes();
  const [booking, moved] = bodies().map((b) => JSON.parse(b).template.name);
  expect(moved).not.toBe(booking);
  expect(fake.rows('whatsapp_messages').at(-1)).toMatchObject({ message_type: 'RESCHEDULED', event: `session:${S}/again/client/${id(50)}.not_known`, state: 'accepted' });
});

it.each([
  ['a message is on its way', () => line({ state: 'sending' }), 409, 'STILL_GOING'],
  ['koott-b still works on the session', () => fake.table('session_work').push({ id: id(60), session_id: S, finished_at: null }), 409, 'STILL_GOING'],
  ['cancelled', () => { fake.table('sessions')[0].status = 'cancelled'; }, 409, 'NOT_NOW'],
  ['begun', () => { fake.table('sessions')[0].scheduled_date = journey.istDate(-1); }, 409, 'NOT_NOW'],
  ['no number', () => { fake.table('clients')[0].phone_number = null; }, 409, 'NO_PHONE'],
  ['a number that is none', () => { fake.table('clients')[0].phone_number = '12'; }, 409, 'NO_PHONE'],
  ['no such session', () => { fake.table('sessions').splice(0); }, 404, 'NOT_FOUND'],
  ['the database is away', () => fake.failNext('whatsapp_messages', 'select', { message: 'away' }), 500, 'INTERNAL_ERROR'],
])('%s: nothing goes out', async (_what, change, status, code) => {
  change();
  expect(said(await yes('client', 'none'))).toEqual([status, code]);
  expect(wire.requests).toHaveLength(0);
});

it('who gets it is not one of the two names, or the yes answers no question: 400', async () => {
  const seen = await question();
  for (const to of ['staff', ['client'], ['therapist'], 'constructor', '__proto__', { client: 1 }, null]) expect((await press({ to, sure: true, seen })).status).toBe(400);
  for (const bad of [undefined, 'x', ['none'], `${id(50)}.a/b`]) expect((await press({ to: 'client', sure: true, seen: bad })).status).toBe(400);
  expect(wire.requests).toHaveLength(0);
});

it('no clear answer: said so, and the same yes sends nothing more', async () => {
  wire.answer = () => 'drop';
  expect(said(await yes('client', 'none'))).toEqual([502, 'NOT_KNOWN']);
  wire.answer = () => ({ status: 200, body: '{"result":true,"id":"m-1"}' });
  expect(said(await yes('client', 'none'))).toEqual([502, 'NOT_KNOWN']);
  expect(wire.requests).toHaveLength(1);
  expect(mockAudit.mock.calls.map((c) => c[4].result)).toEqual(['not known']);
});

it('refused: not sent; the same yes gets the question again, and the new yes sends', async () => {
  wire.answer = () => ({ status: 401, body: '{}' });
  expect(said(await yes('client', 'none'))).toEqual([502, 'NOT_SENT']);
  wire.answer = () => ({ status: 200, body: '{"result":true,"id":"m-1"}' });
  wire.requests.length = 0;
  const old = await yes('client', 'none');
  expect([said(old), wire.requests.length]).toEqual([[409, 'ASK_FIRST'], 0]);
  expect((await yes('client', old.body.seen)).status).toBe(200);
  expect(mockAudit.mock.calls.map((c) => c[4].result)).toEqual(['not sent', 'sent']);
});

it('after a refusal the first yes comes again beside another person’s yes to the new question: one message', async () => {
  const old = await question();
  wire.answer = () => ({ status: 401, body: '{}' });
  await yes('client', old);
  const seen = await question();
  wire.requests.length = 0;
  wire.answer = () => new Promise((r) => { setTimeout(() => r({ status: 200, body: '{"result":true,"id":"m-1"}' }), 100); });
  let n = 0;
  let open;
  const both = new Promise((r) => { open = r; });
  mockGate = () => { n += 1; if (n === 2) open(); return both; };
  const r = await Promise.all([yes('client', old), yes('client', seen, { who: ADMIN, role: 'admin' })]).finally(() => { mockGate = null; });
  expect([wire.requests.length, r.map((x) => x.status), r[0].body.code]).toEqual([1, [409, 200], expect.stringMatching(/ASK_FIRST|STILL_GOING/)]);
});

it('the database itself refuses a second message for one yes, also after a refusal', async () => {
  const { claim, finish } = require('../utils/whatsapp/record');
  const message = { type: 'BOOKING_CONFIRMATION', subject: `session:${S}`, recipient: 'client', again: 'none' };
  await finish((await claim(message, 'interakt')).id, 'refused');
  expect(await claim(message, 'interakt')).toEqual({ line: expect.objectContaining({ state: 'refused' }) });
});

it('client and therapist sent together: no settled note comes back, and the client’s mark stays', async () => {
  let n = 0;
  let open;
  const both = new Promise((r) => { open = r; });
  wire.answer = () => { n += 1; if (n === 2) open(); return both.then(() => ({ status: 200, body: '{"result":true,"id":"m-1"}' })); };
  await Promise.all([yes('client', 'none'), yes('therapist', 'none')]);
  expect([wire.requests.length, session().whatsapp_error, session().whatsapp_sent_at]).toEqual([2, null, expect.any(String)]);
});

it('a note written while the other one’s message was on its way stays', async () => {
  fake.table('sessions')[0].whatsapp_error = null;
  let let1;
  let first = true;
  wire.answer = () => { if (!first) return 'drop'; first = false; return new Promise((r) => { let1 = () => r({ status: 200, body: '{"result":true,"id":"m-1"}' }); }); };
  const a = yes('client', 'none').then((r) => r);
  while (!let1) await new Promise((r) => { setTimeout(r, 5); });
  expect(said(await yes('therapist', 'none'))).toEqual([502, 'NOT_KNOWN']);
  let1();
  expect((await a).status).toBe(200);
  expect(session().whatsapp_error).toBe('therapist: not known, it may have arrived');
});

it('the note changes between reading and writing: read again, nothing lost', async () => {
  const { noteSent } = require('../utils/whatsapp/record');
  const { supabaseAdmin } = require('../config/supabase');
  const real = supabaseAdmin.from.bind(supabaseAdmin);
  let once = true;
  jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
    const q = real(name);
    const update = q.update.bind(q);
    q.update = (row) => { if (once && name === 'sessions') { once = false; fake.table('sessions')[0].whatsapp_error += '; therapist: not known, it may have arrived'; } return update(row); };
    return q;
  });
  await noteSent(S, 'client');
  expect([once, session().whatsapp_error]).toEqual([false, 'therapist: not sent (x); therapist: not known, it may have arrived']);
});

it('Operations and admins may; HR, therapists, clients and strangers may not', async () => {
  const body = { to: 'client', seen: 'none' };
  expect((await press(body, { who: ADMIN, role: 'admin' })).body.code).toBe('ASK_FIRST');
  for (const who of [{ who: HR, role: 'hr' }, { who: IDS.therapist, role: 'psychologist' }, { who: IDS.user, role: 'client' }]) expect((await press({ ...body, sure: true }, who)).status).toBe(403);
  const stranger = () => request(app).post(`/api/admin/sessions/${S}/whatsapp-again`);
  expect((await stranger().set('Origin', 'http://localhost:3000').send({ ...body, sure: true })).status).toBe(401);
  expect((await stranger().send({ ...body, sure: true })).status).toBe(403); // not even from the site
  expect(wire.requests).toHaveLength(0);
});

it('scripts/repair-bookings.js no longer lists the session as "nobody told"', async () => {
  const told = async () => (await findHalfDone()).bookings.some((b) => b.wants.includes('told'));
  expect(await told()).toBe(true);
  await yes('therapist');
  expect(await told()).toBe(false);
});
