/**
 * Story 11.1, requirement 10 (E11; R1, AD-14): one role matrix for clinical data.
 *
 * Rows: client, own therapist, other therapist, superadmin, admin, operations, hr, marketing,
 * finance, staff (and a second client for "another client"). Cells: chat read and write,
 * a client's session history, the staff session list and single session, the finance
 * session list and single session, private notes with and without an unlock, the role grant,
 * and the therapist profile. Each cell's status and the fields present or absent follow
 * requirements 1–6:
 *
 *   SB-03  chats answer only their client and therapist (admins kept, held)
 *   SB-04  a therapist sees a client's history only with a session of their own
 *   SB-05  no staff answer carries private notes; finance gets no clinical fields
 *   SB-13  only a superadmin grants admin / superadmin; nobody changes their own role
 *   SB-15  the therapist profile carries no password hash or Google token
 *   SB-16  private notes only through GET /sessions/:id/private-notes after an unlock
 *
 * The real server.js app on the in-memory fake Supabase (support/fakeSupabase.cjs). No network.
 * Markers: every private note holds "PRIV-", summaries "SUM-", reports "RPT-", feedback "FDBK-".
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

const id = (n) => `0e2e1100-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = {
  client: id(1), client2: id(2), therapist: id(3), therapist2: id(4), superadmin: id(5), admin: id(6),
  operations: id(7), hr: id(8), marketing: id(9), finance: id(10), staff: id(11), target: id(12),
};
const C = { c1: id(101), c2: id(102) };
const S = { a: id(201), b: id(202), c: id(203) };
const CONV = id(301);
const NOTES_PASSWORD = 'notes-pass-123';
let notesHash;
beforeAll(async () => { notesHash = await bcrypt.hash(NOTES_PASSWORD, 4); });

const staffUser = (role) => ({ id: P[role], email: `${role}@e2e.test`, role, is_active: true, name: `Test ${role}` });

function seed() {
  fake.reset({
    users: [
      { id: P.client, email: 'c1@e2e.test', role: 'client', is_active: true, name: 'Client One' },
      { id: P.client2, email: 'c2@e2e.test', role: 'client', is_active: true, name: 'Client Two' },
      { id: P.target, email: 'target@e2e.test', role: 'client', is_active: true, name: 'Target' },
      ...['superadmin', 'admin', 'operations', 'hr', 'marketing', 'finance', 'staff'].map(staffUser),
    ],
    clients: [
      { id: C.c1, user_id: P.client, first_name: 'Client', last_name: 'One' },
      { id: C.c2, user_id: P.client2, first_name: 'Client', last_name: 'Two' },
    ],
    psychologists: [
      {
        id: P.therapist, first_name: 'Own', last_name: 'Therapist', email: 't1@e2e.test', is_active: true,
        password_hash: '$2b$04$loginhashloginhashloginhashloginhashlogi',
        private_note_password_hash: notesHash,
        google_calendar_credentials: { access_token: 'ya29.secret', refresh_token: '1//secret' },
      },
      {
        id: P.therapist2, first_name: 'Other', last_name: 'Therapist', email: 't2@e2e.test', is_active: true,
        password_hash: 'x', private_note_password_hash: notesHash,
      },
    ],
    sessions: [
      {
        id: S.a, client_id: C.c1, psychologist_id: P.therapist, status: 'completed',
        scheduled_date: '2026-11-02', scheduled_time: '10:00:00', created_at: '2026-10-01T00:00:00Z', price: 1500,
        session_notes: 'PRIV-A therapist note\n\n--- Report ---\nRPT-A for operations',
        report: 'RPT-A for operations', summary: 'SUM-A for the client', session_summary: 'SUM-A for the client',
        feedback: 'FDBK-A', client_feedback: 'FDBK-A client', summary_notes: null, notes: 'booking note A',
      },
      {
        id: S.b, client_id: C.c1, psychologist_id: P.therapist, status: 'completed',
        scheduled_date: '2026-11-01', scheduled_time: '10:00:00', created_at: '2026-10-01T00:00:00Z', price: 1500,
        session_notes: 'PRIV-B no separator', summary_notes: 'PRIV-B summary notes',
        report: 'RPT-B', summary: 'SUM-B', session_summary: null, feedback: null, client_feedback: null,
      },
      {
        id: S.c, client_id: C.c2, psychologist_id: P.therapist2, status: 'booked',
        scheduled_date: '2026-12-20', scheduled_time: '11:00:00', created_at: '2026-10-01T00:00:00Z', price: 1500,
        session_notes: 'booking note C', summary_notes: null,
      },
    ],
    conversations: [{ id: CONV, client_id: C.c1, psychologist_id: P.therapist, session_id: S.a, is_active: true }],
    messages: [{ id: id(401), conversation_id: CONV, sender_id: P.client, sender_type: 'client', content: 'hello', created_at: '2026-11-02T10:00:00Z' }],
  });
}

beforeEach(() => { seed(); globalCache.clear(); });

const ROLE_OF = {
  client: 'client', client2: 'client', therapist: 'psychologist', therapist2: 'psychologist', superadmin: 'superadmin',
  admin: 'admin', operations: 'operations', hr: 'hr', marketing: 'marketing', finance: 'finance', staff: 'staff',
};
const tokens = {};
const tokenOf = (who) => {
  if (!tokens[who]) {
    tokens[who] = jwt.sign({ userId: P[who], role: ROLE_OF[who], iat_ms: Date.now(), jti: `${who}-matrix` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  }
  return tokens[who];
};
let ip = 0;
/** A call as `who` (Bearer, so writes need no Origin); `cookie` adds a Cookie header. */
function call(method, path, who, { body, cookie } = {}) {
  // Origin: the admin and superadmin routers check it on every write (middleware/csrf.js).
  let r = request(srv)[method](path).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000');
  if (who) r = r.set('Authorization', `Bearer ${tokenOf(who)}`);
  if (cookie) r = r.set('Cookie', cookie);
  return body ? r.send(body) : r;
}
const text = (res) => JSON.stringify(res.body);
// messageController answers successResponse(message, data) in that (swapped) order today, so
// the list is at body.message.messages; koott-f reads either place. Shape kept as it is.
const messagesOf = (res) => (res.body.data && res.body.data.messages) || (res.body.message && res.body.message.messages);

const ALL = ['client', 'client2', 'therapist', 'therapist2', 'superadmin', 'admin', 'operations', 'hr', 'marketing', 'finance', 'staff'];
const except = (...keep) => ALL.filter((w) => !keep.includes(w));

/** The therapist's unlock cookie: verify with the right password; the Cookie header value. */
async function unlockAs(who) {
  const res = await call('post', '/api/psychologists/private-notes/verify', who, { body: { password: NOTES_PASSWORD } });
  expect(res.status).toBe(200);
  const raw = [].concat(res.headers['set-cookie'] || []);
  const line = raw.find((c) => c.startsWith('koott_notes_unlock='));
  expect(line).toBeDefined();
  return line.split(';')[0];
}

// ── SB-03: therapy chats ───────────────────────────────────────────────────────
describe('SB-03 chats answer only their client and therapist (admins held)', () => {
  const READ = `/api/messages/conversations/${CONV}/messages`;
  const MAY = ['client', 'therapist', 'admin', 'superadmin'];

  test.each(MAY)('%s reads the conversation: 200', async (who) => {
    const res = await call('get', READ, who);
    expect(res.status).toBe(200);
    expect(messagesOf(res)).toHaveLength(1);
  });

  test.each(except(...MAY))('%s reads the conversation: 403, no messages', async (who) => {
    const res = await call('get', READ, who);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: expect.any(String), message: expect.any(String) });
    expect(res.body.data).toBeUndefined();
    expect(text(res)).not.toMatch(/hello/);
  });

  test.each(except(...MAY))('%s writes to the conversation: 403, nothing written', async (who) => {
    const send = await call('post', READ, who, { body: { content: 'from outside' } });
    expect(send.status).toBe(403);
    const read = await call('put', `/api/messages/conversations/${CONV}/read`, who);
    expect(read.status).toBe(403);
    const create = await call('post', '/api/messages/conversations', who, { body: { sessionId: S.a } });
    expect(create.status).toBe(403);
    expect(fake.rows('messages')).toHaveLength(1);
    expect(fake.rows('messages')[0].is_read).toBeUndefined();
    expect(fake.rows('conversations')).toHaveLength(1);
  });

  test.each(['client', 'therapist'])('%s writes to their conversation: 200', async (who) => {
    const res = await call('post', READ, who, { body: { content: 'hello again' } });
    expect(res.status).toBe(200);
    expect(fake.rows('messages')).toHaveLength(2);
  });
});

// ── SB-04: a client's session history ─────────────────────────────────────────
describe('SB-04 a therapist sees a client\'s history only with a session of their own', () => {
  const HISTORY = `/api/psychologists/clients/${C.c1}/session-history`;

  test('own therapist: 200, today\'s list, no private notes, has_private_notes', async () => {
    const res = await call('get', HISTORY, 'therapist');
    expect(res.status).toBe(200);
    const list = res.body.data.sessions;
    expect(list.map((s) => s.id).sort()).toEqual([S.a, S.b].sort());
    expect(text(res)).not.toMatch(/PRIV-/);
    expect(list.every((s) => !('summary_notes' in s))).toBe(true);
    expect(list.find((s) => s.id === S.a)).toMatchObject({ report: 'RPT-A for operations', summary: 'SUM-A for the client', has_private_notes: true });
    expect(list.find((s) => s.id === S.b).has_private_notes).toBe(true);
  });

  test('other therapist (no session with that client): 403, no rows', async () => {
    const res = await call('get', HISTORY, 'therapist2');
    expect(res.status).toBe(403);
    expect(res.body.data).toBeUndefined();
    expect(text(res)).not.toMatch(/RPT-|SUM-|PRIV-/);
  });

  test('other therapist with a cancelled session of their own with that client: 200', async () => {
    fake.reset({ ...fakeSeedWith({ id: id(299), client_id: C.c1, psychologist_id: P.therapist2, status: 'cancelled', scheduled_date: '2026-09-01' }) });
    const res = await call('get', HISTORY, 'therapist2');
    expect(res.status).toBe(200);
    expect(text(res)).toMatch(/RPT-A/); // other therapists' reports included, as today
    expect(text(res)).not.toMatch(/PRIV-/);
    expect(res.body.data.sessions.every((s) => s.has_private_notes === false)).toBe(true);
  });

  test('superadmin keeps today\'s access (held): 200 without private notes', async () => {
    const res = await call('get', HISTORY, 'superadmin');
    expect(res.status).toBe(200);
    expect(text(res)).not.toMatch(/PRIV-/);
  });

  test.each(except('therapist', 'therapist2', 'superadmin'))('%s: 403', async (who) => {
    const res = await call('get', HISTORY, who);
    expect(res.status).toBe(403);
  });
});

/** The seed plus one extra session row (seed() then append). */
function fakeSeedWith(extraSession) {
  seed();
  const tables = {};
  ['users', 'clients', 'psychologists', 'sessions', 'conversations', 'messages'].forEach((t) => { tables[t] = fake.rows(t); });
  tables.sessions.push(extraSession);
  return tables;
}

// ── SB-05: staff session answers ─────────────────────────────────────────────
describe('SB-05 staff answers carry no private notes; finance no clinical fields', () => {
  const ADMIN_READERS = ['superadmin', 'admin', 'operations'];

  test.each(ADMIN_READERS)('%s: GET /api/admin/sessions/all keeps summary/report, no private notes', async (who) => {
    const res = await call('get', '/api/admin/sessions/all?limit=50', who);
    expect(res.status).toBe(200);
    expect(text(res)).not.toMatch(/PRIV-/);
    expect(text(res)).not.toMatch(/summary_notes/);
    const a = res.body.data.sessions.find((s) => s.id === S.a);
    expect(a).toMatchObject({ report: 'RPT-A for operations', summary: 'SUM-A for the client' });
    // SB-05 hold: the Edit form's session notes as today minus the private part (report part)
    expect(a.session_notes).toBe('RPT-A for operations');
    const b = res.body.data.sessions.find((s) => s.id === S.b);
    expect(b.session_notes).toBe(''); // completed, no separator, all of it private
    const c = res.body.data.sessions.find((s) => s.id === S.c);
    expect(c.session_notes).toBe('booking note C'); // not completed, no separator: booking notes stay
  });

  test.each(ADMIN_READERS)('%s: GET /api/admin/sessions/:id keeps summary/report, no private notes', async (who) => {
    for (const sid of [S.a, S.b]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call('get', `/api/admin/sessions/${sid}`, who);
      expect(res.status).toBe(200);
      expect(text(res)).not.toMatch(/PRIV-/);
      expect(text(res)).toMatch(/RPT-/);
    }
  });

  test('the bookings CSV carries no notes', async () => {
    const res = await call('get', '/api/admin/sessions/all?format=csv', 'admin');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/PRIV-|RPT-|SUM-|FDBK-/);
  });

  test.each(except(...ADMIN_READERS))('%s: GET /api/admin/sessions/all and /:id are 403', async (who) => {
    expect((await call('get', '/api/admin/sessions/all', who)).status).toBe(403);
    expect((await call('get', `/api/admin/sessions/${S.a}`, who)).status).toBe(403);
  });

  const FINANCE_READERS = ['superadmin', 'admin', 'finance'];
  test.each(FINANCE_READERS)('%s: the finance session answers carry no private notes or feedback; the Edit form\'s fields stay', async (who) => {
    const list = await call('get', '/api/finance/sessions/all?limit=50', who);
    expect(list.status).toBe(200);
    expect(list.body.data.sessions.length).toBeGreaterThan(0);
    const one = await call('get', `/api/finance/sessions/${S.a}`, who);
    expect(one.status).toBe(200);
    for (const res of [list, one]) {
      expect(text(res)).not.toMatch(/PRIV-|FDBK-/);
      expect(text(res)).not.toMatch(/"(summary_notes|feedback|client_feedback)":/);
    }
    // SB-05 hold: AdminEditSessionModal on /finance/sessions shows these today (minus private notes)
    const a = list.body.data.sessions.find((s) => s.id === S.a);
    expect(a).toMatchObject({ session_notes: 'RPT-A for operations', report: 'RPT-A for operations', summary: 'SUM-A for the client', session_summary: 'SUM-A for the client' });
  });

  test.each(except(...FINANCE_READERS))('%s: the finance session answers are 403', async (who) => {
    expect((await call('get', '/api/finance/sessions/all', who)).status).toBe(403);
    expect((await call('get', `/api/finance/sessions/${S.a}`, who)).status).toBe(403);
  });

  test('a staff edit\'s answer carries no private notes (admin and finance PUT)', async () => {
    const admin = await call('put', `/api/admin/sessions/${S.a}`, 'admin', { body: { notes: 'booking note A2' } });
    expect(admin.status).toBe(200);
    expect(text(admin)).not.toMatch(/PRIV-/);
    const finance = await call('put', `/api/finance/sessions/${S.b}`, 'finance', { body: { notes: 'x' } });
    expect(finance.status).toBe(200);
    expect(text(finance)).not.toMatch(/PRIV-|FDBK-/);
  });
});

// ── SB-16: private notes after an unlock ──────────────────────────────────────
describe('SB-16 private notes only after a server-side unlock', () => {
  const NOTES = (sid) => `/api/psychologists/sessions/${sid}/private-notes`;

  test('own therapist\'s session list: no private notes, has_private_notes', async () => {
    const res = await call('get', '/api/psychologists/sessions?limit=50', 'therapist');
    expect(res.status).toBe(200);
    expect(text(res)).not.toMatch(/PRIV-/);
    const list = res.body.data.sessions;
    expect(list.find((s) => s.id === S.a)).toMatchObject({ has_private_notes: true, report: 'RPT-A for operations' });
    expect(list.find((s) => s.id === S.b)).toMatchObject({ has_private_notes: true });
    expect(list.every((s) => !('summary_notes' in s))).toBe(true);
  });

  test('own therapist, no unlock: 403 NOTES_LOCKED', async () => {
    const res = await call('get', NOTES(S.a), 'therapist');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'NOTES_LOCKED' });
  });

  test('own therapist with an unlock: 200 { private_notes }', async () => {
    const cookie = await unlockAs('therapist');
    const a = await call('get', NOTES(S.a), 'therapist', { cookie });
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ success: true, message: expect.any(String), data: { private_notes: 'PRIV-A therapist note' } });
    const b = await call('get', NOTES(S.b), 'therapist', { cookie });
    expect(b.body.data.private_notes).toBe('PRIV-B summary notes');
  });

  test('another therapist\'s session, even with their own unlock: 404', async () => {
    const cookie = await unlockAs('therapist2');
    const res = await call('get', NOTES(S.a), 'therapist2', { cookie });
    expect(res.status).toBe(404);
    expect(text(res)).not.toMatch(/PRIV-/);
  });

  test('another therapist\'s unlock cookie does not open the own therapist\'s notes', async () => {
    const cookie = await unlockAs('therapist2');
    const res = await call('get', NOTES(S.a), 'therapist', { cookie });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOTES_LOCKED');
  });

  test('superadmin (passes requirePsychologist): 404', async () => {
    expect((await call('get', NOTES(S.a), 'superadmin')).status).toBe(404);
  });

  test.each(except('therapist', 'therapist2', 'superadmin'))('%s: 403', async (who) => {
    const res = await call('get', NOTES(S.a), who);
    expect(res.status).toBe(403);
    expect(text(res)).not.toMatch(/PRIV-/);
  });
});

// ── SB-13: role grants ──────────────────────────────────────────────────────
describe('SB-13 only a superadmin grants admin or superadmin; nobody changes their own role', () => {
  const ROLE = (uid) => `/api/admin/users/${uid}/role`;
  const roleOf = (uid) => fake.rows('users').find((u) => u.id === uid).role;

  test.each(['admin', 'superadmin'])('an admin granting %s: 403, no row changes', async (newRole) => {
    const res = await call('put', ROLE(P.target), 'admin', { body: { new_role: newRole } });
    expect(res.status).toBe(403);
    expect(roleOf(P.target)).toBe('client');
  });

  test('an admin making themselves superadmin: 409 OWN_ROLE, no row changes', async () => {
    const res = await call('put', ROLE(P.admin), 'admin', { body: { new_role: 'superadmin' } });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('OWN_ROLE');
    expect(roleOf(P.admin)).toBe('admin');
  });

  test('a superadmin changing their own role: 409 OWN_ROLE', async () => {
    const res = await call('put', ROLE(P.superadmin), 'superadmin', { body: { new_role: 'admin' } });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('OWN_ROLE');
    expect(roleOf(P.superadmin)).toBe('superadmin');
  });

  test('a superadmin granting admin: 200, role changed, both audit rows', async () => {
    const res = await call('put', ROLE(P.target), 'superadmin', { body: { new_role: 'admin' } });
    expect(res.status).toBe(200);
    expect(roleOf(P.target)).toBe('admin');
    const actions = fake.rows('audit_logs').map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['UPDATE_USER_ROLE', 'RECORD_CHANGED']));
  });

  test('an admin changing a client to finance: 200 as today', async () => {
    const res = await call('put', ROLE(P.target), 'admin', { body: { new_role: 'finance' } });
    expect(res.status).toBe(200);
    expect(roleOf(P.target)).toBe('finance');
  });

  test.each(except('admin', 'superadmin'))('%s: 403', async (who) => {
    const res = await call('put', ROLE(P.target), who, { body: { new_role: 'finance' } });
    expect(res.status).toBe(403);
    expect(roleOf(P.target)).toBe('client');
  });
});

// ── SB-15: the therapist profile ─────────────────────────────────────────────
describe('SB-15 the therapist profile sends no secrets', () => {
  const SECRET = /password_hash|private_note_password_hash|google_calendar_credentials|access_token|refresh_token|ya29|1\/\/secret/;

  test('own therapist: 200, no hash or Google token', async () => {
    const res = await call('get', '/api/psychologists/profile', 'therapist');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: P.therapist, first_name: 'Own' });
    expect(text(res)).not.toMatch(SECRET);
  });

  test('the profile read names its columns (no select *)', async () => {
    fake.log.length = 0;
    await call('get', '/api/psychologists/profile', 'therapist');
    const reads = fake.log.filter((q) => q.table === 'psychologists' && q.op === 'select' && q.filters.some((f) => f.val === P.therapist));
    const profileRead = reads.find((q) => /first_name/.test(String(q.select)));
    expect(profileRead).toBeDefined();
    expect(profileRead.select).not.toMatch(/\*|password_hash|google_calendar_credentials/);
  });

  test('a database missing a listed column: select * read, secrets still removed', async () => {
    await call('get', '/api/psychologists/profile', 'therapist'); // the sign-in is now cached
    fake.failNext('psychologists', 'select', { code: '42703', message: 'column psychologists.slug does not exist' });
    const res = await call('get', '/api/psychologists/profile', 'therapist');
    expect(res.status).toBe(200);
    expect(res.body.data.first_name).toBe('Own');
    expect(text(res)).not.toMatch(SECRET);
  });

  test('a profile update\'s answer: no secrets', async () => {
    const res = await call('put', '/api/psychologists/profile', 'therapist', { body: { description: 'Updated' } });
    expect(text(res)).not.toMatch(SECRET);
  });

  test('the private-notes status keeps its boolean', async () => {
    const res = await call('get', '/api/psychologists/private-notes/status', 'therapist');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ hasPassword: true });
  });

  test('GET /api/admin/reschedule-requests: no Google token (5637cd9, E11 half)', async () => {
    fake.reset({
      ...fakeSeedWith({ id: id(298), client_id: C.c1, psychologist_id: P.therapist, status: 'booked', scheduled_date: '2026-12-01' }),
      notifications: [{ id: id(501), type: 'warning', title: 'Reschedule request', message: 'Client asked to reschedule', related_type: 'session', related_id: id(298), created_at: '2026-11-20T00:00:00Z' }],
    });
    const res = await call('get', '/api/admin/reschedule-requests', 'admin');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].psychologist.id).toBe(P.therapist);
    expect(text(res)).not.toMatch(SECRET);
  });

  test.each(except('therapist', 'therapist2', 'superadmin'))('%s: 403', async (who) => {
    expect((await call('get', '/api/psychologists/profile', who)).status).toBe(403);
  });
});
