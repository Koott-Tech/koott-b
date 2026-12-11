/**
 * Story 11.1 follow-up (2026-12-12, epic Notes "Runner (2026-12-11)"): a client's own answers
 * never carry the therapist's private notes. Requirement 3 (R1: private notes leave koott-b only
 * through the unlocked notes route) extended to the client routes (/api/clients/*).
 *
 *   - no `summary_notes` on any session row a client receives;
 *   - `session_notes` without its private part: on a completed session, or one whose notes
 *     hold the separator, the report part after it ('' when none; a report-only completion's
 *     text as it is). That is what the client screens showed minus the private notes:
 *     koott-f ClientDashboard's history ("Notes from …") reads session_notes, /profile/reports
 *     reads summary / session_summary / report;
 *   - an open session's booking notes (session_notes without a separator) and the client's own
 *     note to the therapist (client_note) stay; summary, session_summary, report stay.
 *
 * The real server.js app on the in-memory fake Supabase. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

// Loading clientController prints set-up notes; keep the run quiet.
const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = loadServer(require);
quiet.mockRestore();
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const { globalCache } = require('../utils/cache');

const id = (n) => `0e2e1300-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER = id(1);
const CLIENT = id(2);
const THERAPIST = id(3);
const S = { sep: id(11), whole: id(12), reportOnly: id(13), booked: id(14), bookedSn: id(15), reverted: id(16) };
const SEP = '\n\n--- Report ---\n';

function seed() {
  fake.reset({
    users: [{ id: USER, email: 'c@e2e.test', role: 'client', is_active: true, name: 'Client' }],
    clients: [{ id: CLIENT, user_id: USER, first_name: 'Client', last_name: 'One' }],
    psychologists: [{ id: THERAPIST, first_name: 'T', last_name: 'One', email: 't@e2e.test', is_active: true }],
    sessions: [
      {
        id: S.sep, client_id: CLIENT, psychologist_id: THERAPIST, status: 'completed', scheduled_date: '2026-11-03', scheduled_time: '10:00:00',
        session_notes: `PRIV-sep therapist note${SEP}RPT-sep`, summary_notes: 'PRIV-summary-notes', report: 'RPT-sep',
        summary: 'SUM-sep', session_summary: 'SUM-sep', client_note: 'CN-sep', feedback: 'FB-sep', price: 1500,
      },
      {
        id: S.whole, client_id: CLIENT, psychologist_id: THERAPIST, status: 'completed', scheduled_date: '2026-11-02', scheduled_time: '10:00:00',
        session_notes: 'PRIV-whole no separator', summary_notes: null, report: 'RPT-whole', summary: 'SUM-whole', price: 1500,
      },
      {
        id: S.reportOnly, client_id: CLIENT, psychologist_id: THERAPIST, status: 'completed', scheduled_date: '2026-11-01', scheduled_time: '10:00:00',
        session_notes: 'RPT-only', summary_notes: null, report: 'RPT-only', summary: 'SUM-only', price: 1500,
      },
      {
        id: S.booked, client_id: CLIENT, psychologist_id: THERAPIST, status: 'booked', scheduled_date: '2027-01-10', scheduled_time: '10:00:00',
        session_notes: 'booking note', client_note: 'CN-booked', price: 1500,
      },
      {
        id: S.bookedSn, client_id: CLIENT, psychologist_id: THERAPIST, status: 'booked', scheduled_date: '2027-01-11', scheduled_time: '10:00:00',
        session_notes: null, summary_notes: 'PRIV-on-open', price: 1500,
      },
      {
        id: S.reverted, client_id: CLIENT, psychologist_id: THERAPIST, status: 'booked', scheduled_date: '2027-01-12', scheduled_time: '10:00:00',
        session_notes: `PRIV-reverted${SEP}RPT-reverted`, price: 1500,
      },
    ],
  });
}
beforeEach(() => { seed(); globalCache.clear(); });

const token = () => jwt.sign({ userId: USER, role: 'client', iat_ms: Date.now(), jti: 'client-private-notes' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
const asClient = (method, path) => request(srv)[method](path)
  .set('Authorization', `Bearer ${token()}`)
  .set('Origin', 'http://localhost:3000');

/** Every session-like object in a body. */
function sessionRows(body, out = []) {
  if (Array.isArray(body)) body.forEach((v) => sessionRows(v, out));
  else if (body && typeof body === 'object') {
    if ('scheduled_date' in body || 'session_notes' in body || 'summary_notes' in body) out.push(body);
    Object.values(body).forEach((v) => sessionRows(v, out));
  }
  return out;
}

function expectNoPrivateNotes(res) {
  expect(res.status).toBe(200);
  expect(JSON.stringify(res.body)).not.toMatch(/PRIV/);
  sessionRows(res.body).forEach((r) => expect(r).not.toHaveProperty('summary_notes'));
}

const byId = (rows) => Object.fromEntries(rows.filter((r) => r.id).map((r) => [r.id, r]));

describe('GET /api/clients/sessions: the client\'s own list has no private notes', () => {
  test('all sessions', async () => {
    const res = await asClient('get', '/api/clients/sessions?limit=20');
    expectNoPrivateNotes(res);
    const rows = byId(res.body.data.sessions);
    expect(Object.keys(rows)).toHaveLength(6);

    // completed, notes + separator + report: the report part stays (ClientDashboard's history)
    expect(rows[S.sep]).toMatchObject({ session_notes: 'RPT-sep', report: 'RPT-sep', summary: 'SUM-sep', session_summary: 'SUM-sep', client_note: 'CN-sep', feedback: 'FB-sep' });
    // completed, private notes with no separator: nothing of them
    expect(rows[S.whole]).toMatchObject({ session_notes: '', report: 'RPT-whole', summary: 'SUM-whole' });
    // a report-only completion stored the report alone: it is the report, shown as it is
    expect(rows[S.reportOnly]).toMatchObject({ session_notes: 'RPT-only', report: 'RPT-only' });
    // open sessions: booking notes and the client's own note stay
    expect(rows[S.booked]).toMatchObject({ session_notes: 'booking note', client_note: 'CN-booked' });
    expect(rows[S.bookedSn].session_notes).toBeNull();
    // a reverted completion (open, notes still hold the separator): the report part only
    expect(rows[S.reverted]).toMatchObject({ session_notes: 'RPT-reverted', report: 'RPT-reverted' });
  });

  test('the Reports page\'s list (status=completed)', async () => {
    const res = await asClient('get', '/api/clients/sessions?status=completed&page=1&limit=5');
    expectNoPrivateNotes(res);
    const rows = byId(res.body.data.sessions);
    expect(rows[S.sep]).toMatchObject({ report: 'RPT-sep', summary: 'SUM-sep' });
  });
});

describe('GET /api/clients/sessions/:id: one session has no private notes', () => {
  test.each([
    ['completed with separator', 'sep', { session_notes: 'RPT-sep', report: 'RPT-sep', summary: 'SUM-sep', client_note: 'CN-sep' }],
    ['completed, no separator', 'whole', { session_notes: '', report: 'RPT-whole' }],
    ['open, booking notes', 'booked', { session_notes: 'booking note', client_note: 'CN-booked' }],
    ['open, summary_notes', 'bookedSn', { session_notes: null }],
  ])('%s', async (_label, key, expected) => {
    const res = await asClient('get', `/api/clients/sessions/${S[key]}`);
    expectNoPrivateNotes(res);
    const [row] = sessionRows(res.body).filter((r) => r.id === S[key]);
    expect(row).toMatchObject(expected);
  });
});

describe('utils/privateNotes { client: true }', () => {
  const pn = require('../utils/privateNotes');
  test('session_notes as its report part; booking notes, client_note, feedback and report fields kept', () => {
    expect(pn.withoutPrivateNotes({ status: 'completed', session_notes: `p${SEP}r`, summary_notes: 'x', report: null, client_note: 'c', feedback: 'f', client_feedback: 'cf' }, { client: true }))
      .toEqual({ status: 'completed', session_notes: 'r', report: 'r', client_note: 'c', feedback: 'f', client_feedback: 'cf' });
    expect(pn.withoutPrivateNotes({ status: 'completed', session_notes: 'p', report: 'r' }, { client: true })).toEqual({ status: 'completed', session_notes: '', report: 'r' });
    expect(pn.withoutPrivateNotes({ status: 'booked', session_notes: 'booking note' }, { client: true })).toEqual({ status: 'booked', session_notes: 'booking note' });
    expect(pn.withoutPrivateNotes({ status: 'booked', session_notes: null, summary_notes: 'p' }, { client: true })).toEqual({ status: 'booked', session_notes: null });
  });
});
