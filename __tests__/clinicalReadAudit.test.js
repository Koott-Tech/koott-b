/**
 * Story 11.1, requirement 9 (AD-20): reads of clinical data by someone outside the care are
 * audited, without their content.
 *
 *   an admin / superadmin reading a conversation's messages  CONVERSATION_MESSAGES_READ  conversation
 *   a client's session history                              CLIENT_SESSION_HISTORY_READ client
 *   a successful private-notes/verify                       PRIVATE_NOTES_UNLOCKED      psychologist
 *   GET /api/psychologists/sessions/:id/private-notes       PRIVATE_NOTES_READ          session
 *   GET /api/safety/alerts (list and CSV)                   SAFETY_ALERTS_READ          safety_alert_list
 *
 * One entry per successful read; each action in the "reads of clinical data" class (kept 365
 * days); no entry holds message text, summaries, notes, reports or alert text (every entry the
 * file causes is read). A client or therapist reading their own conversation writes none;
 * GET /api/admin/sessions/:id keeps its RECORD_VIEWED entry.
 *
 * The real server.js app on the in-memory fake Supabase. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const { globalCache } = require('../utils/cache');
const { A, CLASSES, classOf } = require('../utils/auditActions');

const id = (n) => `0e2e1400-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = { client: id(1), therapist: id(2), admin: id(3), superadmin: id(4), operations: id(5) };
const CLIENT = id(11);
const SESSION = id(21);
const CONV = id(31);
const PASSWORD = 'notes-pass-123';
// Content markers: none may appear in any audit entry.
const CONTENT = /MSG-TEXT|SUM-TEXT|RPT-TEXT|PRIV-TEXT|ALERT-TEXT/;
let hash;
beforeAll(async () => { hash = await bcrypt.hash(PASSWORD, 4); });

function seed() {
  fake.reset({
    users: [
      { id: P.client, email: 'c@e2e.test', role: 'client', is_active: true },
      { id: P.admin, email: 'a@e2e.test', role: 'admin', is_active: true },
      { id: P.superadmin, email: 's@e2e.test', role: 'superadmin', is_active: true },
      { id: P.operations, email: 'o@e2e.test', role: 'operations', is_active: true },
    ],
    clients: [{ id: CLIENT, user_id: P.client, first_name: 'C', last_name: 'One' }],
    psychologists: [{ id: P.therapist, first_name: 'T', last_name: 'One', email: 't@e2e.test', is_active: true, private_note_password_hash: hash }],
    sessions: [{
      id: SESSION, client_id: CLIENT, psychologist_id: P.therapist, status: 'completed', scheduled_date: '2026-11-02', scheduled_time: '10:00:00',
      session_notes: 'PRIV-TEXT\n\n--- Report ---\nRPT-TEXT', report: 'RPT-TEXT', summary: 'SUM-TEXT',
    }],
    conversations: [{ id: CONV, client_id: CLIENT, psychologist_id: P.therapist, session_id: SESSION, is_active: true }],
    messages: [{ id: id(41), conversation_id: CONV, sender_id: P.client, sender_type: 'client', content: 'MSG-TEXT', created_at: '2026-11-02T10:00:00Z' }],
    safety_alerts: [{ id: id(51), raised_by_type: 'psychologist', raised_by_id: P.therapist, status: 'open', message: 'ALERT-TEXT', created_at: '2026-11-03T10:00:00Z' }],
  });
}
beforeEach(() => { seed(); globalCache.clear(); });

const ROLE = { client: 'client', therapist: 'psychologist', admin: 'admin', superadmin: 'superadmin', operations: 'operations' };
const tokens = {};
// One login per person for the whole file (the unlock is bound to the login's token).
const token = (who) => (tokens[who] = tokens[who] || jwt.sign({ userId: P[who], role: ROLE[who], iat_ms: Date.now(), jti: `${who}-audit` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }));
const call = (method, path, who, { body, cookie } = {}) => {
  let r = request(srv)[method](path).set('Authorization', `Bearer ${token(who)}`).set('Origin', 'http://localhost:3000');
  if (cookie) r = r.set('Cookie', cookie);
  return body ? r.send(body) : r;
};

const entries = (action) => fake.rows('audit_logs').filter((r) => !action || r.action === action);
/** Entries written after the answer (route middleware on 'finish'): wait for them. */
async function eventually(action, n) {
  for (let i = 0; i < 50 && entries(action).length < n; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 10));
  }
  return entries(action);
}

afterEach(() => {
  // Every entry this file caused: no clinical content anywhere in it.
  entries().forEach((row) => expect(JSON.stringify(row)).not.toMatch(CONTENT));
});

test('the five actions are in the "reads of clinical data" class', () => {
  [A.CONVERSATION_MESSAGES_READ, A.CLIENT_SESSION_HISTORY_READ, A.PRIVATE_NOTES_UNLOCKED, A.PRIVATE_NOTES_READ, A.SAFETY_ALERTS_READ]
    .forEach((a) => expect(classOf(a)).toBe(CLASSES.CLINICAL_READ));
});

describe('chat reads', () => {
  test.each(['admin', 'superadmin'])('%s reading a conversation: one entry, who / which conversation / when', async (who) => {
    const res = await call('get', `/api/messages/conversations/${CONV}/messages`, who);
    expect(res.status).toBe(200);
    const rows = entries(A.CONVERSATION_MESSAGES_READ);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: P[who], user_role: who, resource: 'conversation', resource_id: CONV, timestamp: expect.any(String) });
    expect(rows[0].details).toEqual({ messages: 1, requestId: expect.any(String) });
  });

  test.each(['client', 'therapist'])('%s reading their own conversation: no entry', async (who) => {
    const res = await call('get', `/api/messages/conversations/${CONV}/messages`, who);
    expect(res.status).toBe(200);
    expect(entries()).toHaveLength(0);
  });

  test('an admin writing to a conversation is not a read: no entry', async () => {
    await call('post', `/api/messages/conversations/${CONV}/messages`, 'admin', { body: { content: 'MSG-TEXT reply' } });
    expect(entries(A.CONVERSATION_MESSAGES_READ)).toHaveLength(0);
  });

  test('a refused read (operations): no entry', async () => {
    expect((await call('get', `/api/messages/conversations/${CONV}/messages`, 'operations')).status).toBe(403);
    expect(entries()).toHaveLength(0);
  });
});

describe('a client\'s session history', () => {
  test('the therapist\'s 200: one entry naming the client', async () => {
    const res = await call('get', `/api/psychologists/clients/${CLIENT}/session-history`, 'therapist');
    expect(res.status).toBe(200);
    const rows = entries(A.CLIENT_SESSION_HISTORY_READ);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: P.therapist, resource: 'client', resource_id: CLIENT });
    expect(rows[0].details).toEqual({ sessions: 1, requestId: expect.any(String) });
  });

  test('a superadmin\'s 200: one entry', async () => {
    expect((await call('get', `/api/psychologists/clients/${CLIENT}/session-history`, 'superadmin')).status).toBe(200);
    expect(entries(A.CLIENT_SESSION_HISTORY_READ)).toHaveLength(1);
  });
});

describe('private notes', () => {
  test('a successful verify: PRIVATE_NOTES_UNLOCKED; a wrong one: none', async () => {
    expect((await call('post', '/api/psychologists/private-notes/verify', 'therapist', { body: { password: 'wrong' } })).status).toBe(400);
    expect(entries()).toHaveLength(0);
    const res = await call('post', '/api/psychologists/private-notes/verify', 'therapist', { body: { password: PASSWORD } });
    expect(res.status).toBe(200);
    const rows = entries(A.PRIVATE_NOTES_UNLOCKED);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: P.therapist, resource: 'psychologist', resource_id: P.therapist });
    expect(JSON.stringify(rows[0])).not.toMatch(/koott_notes_unlock|eyJ/);
  });

  test('a read: PRIVATE_NOTES_READ naming the session; a locked read: none', async () => {
    expect((await call('get', `/api/psychologists/sessions/${SESSION}/private-notes`, 'therapist')).status).toBe(403);
    expect(entries(A.PRIVATE_NOTES_READ)).toHaveLength(0);
    const v = await call('post', '/api/psychologists/private-notes/verify', 'therapist', { body: { password: PASSWORD } });
    const cookie = [].concat(v.headers['set-cookie']).find((c) => c.startsWith('koott_notes_unlock=')).split(';')[0];
    const res = await call('get', `/api/psychologists/sessions/${SESSION}/private-notes`, 'therapist', { cookie });
    expect(res.status).toBe(200);
    const rows = entries(A.PRIVATE_NOTES_READ);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: P.therapist, resource: 'session', resource_id: SESSION });
  });
});

describe('the safety alert list', () => {
  test('JSON: one entry for the list, the status filter named', async () => {
    const res = await call('get', '/api/safety/alerts?status=open', 'admin');
    expect(res.status).toBe(200);
    const rows = await eventually(A.SAFETY_ALERTS_READ, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: P.admin, resource: 'safety_alert_list', resource_id: null });
    expect(rows[0].details).toEqual({ format: 'json', status: 'open', requestId: expect.any(String) });
  });

  test('CSV: one entry for the export (not one per page)', async () => {
    const res = await call('get', '/api/safety/alerts?format=csv', 'admin');
    expect(res.status).toBe(200);
    const rows = await eventually(A.SAFETY_ALERTS_READ, 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(entries(A.SAFETY_ALERTS_READ)).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ format: 'csv', status: 'all' });
  });
});

test('GET /api/admin/sessions/:id keeps its existing RECORD_VIEWED entry', async () => {
  expect((await call('get', `/api/admin/sessions/${SESSION}`, 'admin')).status).toBe(200);
  const rows = await eventually(A.RECORD_VIEWED, 1);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ resource: 'session', resource_id: SESSION });
});

test('utils/clinicalReadAudit drops any detail that is not an id, count, flag or short code', () => {
  const { safeDetails } = require('../utils/clinicalReadAudit');
  expect(safeDetails({ sessions: 2, ok: true, format: 'csv', note: 'PRIV-TEXT with spaces', obj: { a: 1 }, long: 'x'.repeat(80) }))
    .toEqual({ sessions: 2, ok: true, format: 'csv' });
});
