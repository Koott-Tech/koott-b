/**
 * Story 5.2, criterion 11: who sees the answers of a completion. Every route of server.js is asked, as
 * a client, as nobody and as finance, in every method, and each whole answer is searched for the
 * made-up words that stand in each part of the report and in each answer. So a new address that lets
 * one of them out is caught here without being named anywhere.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(120000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('googleapis', () => require('./support/fakeGoogleSheets.cjs').fakeGoogle().module);
const mockStub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => mockStub());
jest.mock('../utils/interaktService', () => mockStub());
jest.mock('../utils/securityNotifications', () => mockStub());
jest.mock('express-rate-limit', () => Object.assign(() => (_req, _res, next) => next(), { ipKeyGenerator: jest.requireActual('express-rate-limit').ipKeyGenerator }));

const dns = require('dns');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { watchRoutes, routesOf } = require('./support/routeList.cjs');
watchRoutes(require);
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const app = loadServer(require);
const { globalCache } = require('../utils/cache');
const { CARE_TEAM_ONLY, reportForOthers } = require('../utils/privateNotes');

let srv;
// One connection for the whole walk: a new one for each of some 12,000 questions uses up this Mac's ports.
const keep = new (require('http').Agent)({ keepAlive: true, maxSockets: 1 });
beforeAll(async () => {
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  // Nothing leaves this Mac, whatever a route tries.
  const { lookup } = dns;
  jest.spyOn(dns, 'lookup').mockImplementation((host, options, done) => (['127.0.0.1', 'localhost'].includes(host) ? lookup(host, options, done)
    : setImmediate(done || options, Object.assign(new Error('no network in this test'), { code: 'ENOTFOUND' }))));
  srv = await listen(app);
});
afterAll(() => { jest.restoreAllMocks(); keep.destroy(); srv.closeAllConnections(); return close(srv); });

const id = (n) => `52200000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [USER, CLIENT, THERAPIST, FINANCE, CONV, PAYMENT, PACK, NOTE, ASSESS, HR, COLLEAGUE, STRANGER] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 31, 32].map(id);
const S = { done: id(11), undone: id(12), old: id(13), booked: id(14), typed: id(15) };
const SEP = '\n\n--- Report ---\n';
const REPORT = 'zmessage to therapists\n\n--- Message to Operations ---\nzoperations\n\n--- Client Opening Statement ---\nzopening\n\n--- Operation Attachments ---\n- [zfile.pdf]: /files/zfile.pdf';
// Each holds a word of its own; `zcondition` cannot come from anywhere else.
const ANSWERS = Object.fromEntries(CARE_TEAM_ONLY.session.map((c) => [c, `z${c}`]));
const DETAILS = Object.fromEntries(CARE_TEAM_ONLY.client.map((c) => [c, `zclient_${c}`]));
const base = { client_id: CLIENT, psychologist_id: THERAPIST, session_type: 'individual', price: 1500, payment_id: PAYMENT, scheduled_time: '10:00:00', package_group_id: PACK, updated_at: '2026-12-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z' };

function seed() {
  globalCache.clear();
  fake.reset({
    users: [{ id: USER, email: 'c@e2e.test', role: 'client', is_active: true, name: 'Client' }, { id: FINANCE, email: 'f@e2e.test', role: 'finance', is_active: true }, { id: HR, email: 'h@e2e.test', role: 'hr', is_active: true }],
    clients: [{ id: CLIENT, user_id: USER, first_name: 'Client', last_name: 'One', phone_number: '+910000000000', ...DETAILS }],
    psychologists: [{ id: THERAPIST, first_name: 'T', last_name: 'One', email: 't@e2e.test', is_active: true, slug: 't-one' },
      { id: COLLEAGUE, first_name: 'C', last_name: 'Two', email: 'c2@e2e.test', is_active: true, slug: 'c-two' }, { id: STRANGER, first_name: 'S', last_name: 'Three', email: 's3@e2e.test', is_active: true, slug: 's-three' }],
    sessions: [
      { ...base, ...ANSWERS, id: S.done, status: 'completed', scheduled_date: '2026-11-03', completion_date: '2026-11-03', summary: 'SUM', session_summary: 'SUM', report: REPORT, summary_notes: 'zprivate', session_notes: `zprivate${SEP}${REPORT}` },
      { ...base, ...ANSWERS, id: S.undone, status: 'booked', scheduled_date: '2027-12-03', completion_date: null, summary: 'SUM', report: REPORT, session_notes: REPORT },
      { ...base, id: S.old, status: 'completed', scheduled_date: '2025-11-03', completion_date: '2025-11-03', report: null, session_notes: `zprivate${SEP}zprivate that held the line itself${SEP}zmessage of old\n\n--- Operation Attachments ---\n- [zfile.pdf]: /files/zfile.pdf` },
      { ...base, id: S.typed, status: 'completed', scheduled_date: '2025-10-03', completion_date: '2025-10-03', report: 'zmessage typed\n---message  to  OPERATIONS---\nzoperations\n— Client opening statement —\nzopening', session_notes: null },
      { ...base, id: id(16), psychologist_id: COLLEAGUE, status: 'booked', scheduled_date: '2027-12-11' },
      { ...base, id: S.booked, status: 'booked', scheduled_date: '2027-12-10', session_notes: 'BOOKING NOTE' },
    ],
    payments: [{ id: PAYMENT, session_id: S.done, client_id: CLIENT, psychologist_id: THERAPIST, amount: 1500, status: 'success', transaction_id: 'tx', razorpay_order_id: 'order_x', created_at: '2026-11-01T00:00:00Z' }],
    client_packages: [{ id: PACK, client_id: CLIENT, psychologist_id: THERAPIST, first_session_id: S.done, payment_id: PAYMENT, total_sessions: 4, remaining_sessions: 1, status: 'active' }],
    conversations: [{ id: CONV, client_id: CLIENT, psychologist_id: THERAPIST, session_id: S.done, is_active: true }],
    messages: [{ id: id(20), conversation_id: CONV, sender_id: USER, sender_type: 'client', content: 'hello', created_at: '2026-11-02T10:00:00Z' }],
    notifications: [{ id: NOTE, user_id: USER, related_id: S.done, related_type: 'session', title: 'Session Completed', created_at: '2026-11-02T10:00:00Z' }],
    receipts: [{ id: id(21), session_id: S.done, payment_id: PAYMENT, receipt_number: 'R1' }],
    assessment_sessions: [{ id: ASSESS, client_id: CLIENT, psychologist_id: THERAPIST, status: 'booked', user_id: USER }],
  });
}

const tokenOf = (userId, role) => jwt.sign({ userId, role, iat_ms: Date.now(), jti: require('crypto').randomUUID() }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
const IDS = { conversationId: CONV, notificationId: NOTE, clientId: CLIENT, psychologistId: THERAPIST, therapistId: THERAPIST, paymentId: PAYMENT, assessmentSessionId: ASSESS, userId: USER, orderId: 'order_x' };
const routes = [...new Map(routesOf(app).filter((r) => r.path.startsWith('/api') && !r.path.includes('*') && r.path !== '/api/images/.*').map((r) => [`${r.method} ${r.path}`, r])).values()];

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function sessionsIn(body, out = []) {
  if (Array.isArray(body)) body.forEach((v) => sessionsIn(v, out));
  else if (body && typeof body === 'object') { if (has(body, 'scheduled_date')) out.push(body); Object.values(body).forEach((v) => sessionsIn(v, out)); }
  return out;
}

/** Every route with every session in its place: { leaks, answered: routes that gave a session }. */
async function askAll(login, forbidden, { reportIsNull = false } = {}) {
  const leaks = [];
  const answered = new Set();
  for (const r of routes) {
    // `all` routes and the ones that sign the caller out are asked once, the others per session.
    const names = (r.path.match(/:\w+/g) || []).map((p) => p.slice(1));
    const perSession = names.some((n) => !IDS[n]) || r.method !== 'GET';
    for (const sid of perSession ? Object.values(S) : [S.done]) {
      seed();
      const path = r.path.replace(/:(\w+)\??/g, (_, n) => IDS[n] || sid);
      const method = r.method === 'ALL' ? 'get' : r.method.toLowerCase();
      let req = request(srv)[method](path).agent(keep).set('Origin', 'http://localhost:3000').timeout({ deadline: 8000 });
      if (login) req = req.set('Authorization', `Bearer ${tokenOf(...login)}`); // a new login each time: some routes end it
      if (method !== 'get') req = req.send({ sessionId: sid, session_id: sid, psychologistId: THERAPIST, note: 'n', notes: 'n', rating: 5, feedback: 'ok', content: 'x', reason: 'made up reason', first_name: 'Client' });
      // eslint-disable-next-line no-await-in-loop
      const res = await req.catch((e) => ({ failed: e.code || e.message, status: 0, text: '', headers: {} }));
      if (res.failed) { leaks.push(`${r.method} ${r.path}: no answer (${res.failed})`); break; }
      const text = `${res.text || ''}${JSON.stringify(res.headers)}`;
      const found = text.match(forbidden);
      if (found) leaks.push(`${r.method} ${r.path} (${r.at}): ${found[0]}`);
      const rows = sessionsIn(res.body);
      if (rows.length) answered.add(`${r.method} ${r.path}`);
      if (reportIsNull && rows.some((s) => (s.report ?? s.session_report ?? null) !== null)) leaks.push(`${r.method} ${r.path}: report is not null`);
    }
  }
  return { leaks: [...new Set(leaks)], answered: [...answered].sort() };
}

const words = [...Object.values(ANSWERS), ...Object.values(DETAILS), 'zoperations', 'zopening', 'zfile', 'zprivate'];
const NOT_FOR_FINANCE = new RegExp(words.join('|'));
const ANY = new RegExp([...words, 'zmessage'].join('|'));

test('there are routes to ask', () => {
  expect(routes.length).toBeGreaterThan(400);
  expect(CARE_TEAM_ONLY.session).toHaveLength(11);
});

test('a client gets no part of a report and no answer of a completion, on any address', async () => {
  const { leaks, answered } = await askAll([USER, 'client'], ANY, { reportIsNull: true });
  expect(leaks).toEqual([]);
  // The search saw sessions, so finding nothing means something.
  expect(answered).toEqual(expect.arrayContaining(['GET /api/clients/sessions', 'GET /api/clients/sessions/:sessionId']));
  process.stdout.write(process.env.SHOW_ROUTES ? `client: ${answered.join('\n  ')}\n` : '');
});

test('nobody signed in gets any of it either', async () => {
  const { leaks } = await askAll(null, ANY, { reportIsNull: true });
  expect(leaks).toEqual([]);
});

test('finance gets the message to therapists and nothing after it, on any address', async () => {
  const { leaks, answered } = await askAll([FINANCE, 'finance'], NOT_FOR_FINANCE);
  expect(leaks).toEqual([]);
  expect(answered).toEqual(expect.arrayContaining(['GET /api/finance/sessions/all']));
  process.stdout.write(process.env.SHOW_ROUTES ? `finance: ${answered.join('\n  ')}\n` : '');
});

test('another therapist of the same client gets the message to other therapists and nothing after it, on any address', async () => {
  const { leaks, answered } = await askAll([COLLEAGUE, 'psychologist'], new RegExp([...Object.values(ANSWERS), 'zoperations', 'zopening', 'zfile', 'zprivate'].join('|')));
  expect(leaks).toEqual([]);
  expect(answered).toEqual(expect.arrayContaining(['GET /api/psychologists/clients/:clientId/session-history']));
  seed();
  const history = async (login) => Object.fromEntries((await request(srv).get(`/api/psychologists/clients/${CLIENT}/session-history`).set('Authorization', `Bearer ${tokenOf(...login)}`)).body.data.sessions.map((s) => [s.id, s]));
  const theirs = await history([COLLEAGUE, 'psychologist']);
  expect(theirs[S.done]).toMatchObject({ summary: 'SUM', report: 'zmessage to therapists', has_private_notes: false });
  expect([theirs[S.old].report, theirs[S.typed].report]).toEqual(['zmessage of old', 'zmessage typed']);
  // An old report text with something in front of the line, in another spelling.
  expect(reportForOthers({ report: `zprivate\n---Report---\n${REPORT}` })).toBe('zmessage to therapists');
  expect((await history([THERAPIST, 'psychologist']))[S.done]).toMatchObject({ report: REPORT, has_private_notes: true });
});

test('a therapist who never saw the client gets nothing of it, on any address', async () => {
  const { leaks } = await askAll([STRANGER, 'psychologist'], new RegExp([...words, 'zmessage', 'SUM'].join('|')));
  expect(leaks).toEqual([]);
});

test('staff who do not run sessions get none of the answers\' own fields, nor private notes', async () => {
  const { leaks, answered } = await askAll([HR, 'hr'], new RegExp([...Object.values(ANSWERS), ...Object.values(DETAILS), 'zprivate'].join('|')));
  expect(leaks).toEqual([]);
  expect(answered).toEqual(['GET /api/admin/psychologists/:psychologistId/booking-details']);
});

test('the client\'s summary, and the note of an open booking, stay', async () => {
  seed();
  const { body } = await request(srv).get('/api/clients/sessions?limit=20').set('Authorization', `Bearer ${tokenOf(USER, 'client')}`);
  const by = Object.fromEntries(body.data.sessions.map((s) => [s.id, s]));
  expect(by[S.done]).toMatchObject({ summary: 'SUM', session_summary: 'SUM', report: null, session_notes: '' });
  expect(by[S.booked].session_notes).toBe('BOOKING NOTE');
});
