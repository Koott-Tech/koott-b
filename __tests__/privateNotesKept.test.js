/**
 * Story 11.1, requirements 3 and 6 (SB-05, SB-16): what counts as a therapist's private notes
 * (utils/privateNotes), and that no save without them wipes them:
 *   - a staff edit (admin or finance PUT /sessions/:id) that sends session_notes for a
 *     completed session leaves the stored session_notes unchanged;
 *   - a staff completion (POST /api/admin/sessions/:id/complete) with an empty summary_notes,
 *     as useBookingActions sends, leaves stored private notes unchanged;
 *   - private notes that stand alone stay private on every way out of "completed" (story 5.2);
 *   - a therapist update or completion that sends no private notes leaves them unchanged.
 *
 * The real server.js app on the in-memory fake Supabase. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const pn = require('../utils/privateNotes');
const { globalCache } = require('../utils/cache');

const id = (n) => `0e2e1200-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = id(1);
const FINANCE = id(2);
const THERAPIST = id(3);
const CLIENT = id(4);
const CLIENT_USER = id(5);
const THERAPIST_USER = id(6);
const S = { done: id(11), sep: id(12), booked: id(13), sn: id(14) };

const SEP = '\n\n--- Report ---\n';

function seed() {
  fake.reset({
    users: [
      { id: ADMIN, email: 'a@e2e.test', role: 'admin', is_active: true },
      { id: FINANCE, email: 'f@e2e.test', role: 'finance', is_active: true },
      { id: THERAPIST_USER, email: 't@e2e.test', role: 'psychologist', is_active: true },
      { id: CLIENT_USER, email: 'c@e2e.test', role: 'client', is_active: true },
    ],
    clients: [{ id: CLIENT, user_id: CLIENT_USER, first_name: 'C', last_name: 'One' }],
    psychologists: [{ id: THERAPIST, first_name: 'T', last_name: 'One', email: 't@e2e.test', is_active: true }],
    sessions: [
      { id: S.done, client_id: CLIENT, psychologist_id: THERAPIST, status: 'completed', scheduled_date: '2026-11-02', scheduled_time: '10:00:00', session_notes: `PRIV note${SEP}RPT report`, report: 'RPT report', summary: 'SUM' },
      { id: S.sep, client_id: CLIENT, psychologist_id: THERAPIST, status: 'booked', scheduled_date: '2026-12-22', scheduled_time: '10:00:00', session_notes: `PRIV reverted${SEP}RPT reverted` },
      { id: S.booked, client_id: CLIENT, psychologist_id: THERAPIST, status: 'booked', scheduled_date: '2026-12-21', scheduled_time: '10:00:00', session_notes: 'booking note' },
      { id: S.sn, client_id: CLIENT, psychologist_id: THERAPIST, status: 'booked', scheduled_date: '2026-12-23', scheduled_time: '10:00:00', summary_notes: 'PRIV summary notes', session_notes: null },
    ],
  });
}
beforeEach(() => { seed(); globalCache.clear(); });

const token = (userId, role) => jwt.sign({ userId, role, iat_ms: Date.now(), jti: `${role}-kept` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
const as = (method, path, userId, role, body) => request(srv)[method](path)
  .set('Authorization', `Bearer ${token(userId, role)}`)
  .set('Origin', 'http://localhost:3000')
  .send(body || {});
const row = (sid) => fake.rows('sessions').find((s) => s.id === sid);

describe('utils/privateNotes', () => {
  test('summary_notes first, else the part before the separator, else all of a completed session\'s notes', () => {
    expect(pn.privateNotesOf({ summary_notes: ' a ', session_notes: `b${SEP}c`, status: 'completed' })).toBe('a');
    expect(pn.privateNotesOf({ summary_notes: '', session_notes: `b${SEP}c`, status: 'booked' })).toBe('b');
    expect(pn.privateNotesOf({ session_notes: 'whole', status: 'completed' })).toBe('whole');
    expect(pn.privateNotesOf({ session_notes: 'booking note', status: 'booked' })).toBeNull();
    expect(pn.privateNotesOf({ session_notes: `${SEP.trimStart()}only report`, status: 'completed' })).toBe(`${SEP.trimStart()}only report`.trim());
    expect(pn.privateNotesOf(null)).toBeNull();
  });

  test('withoutPrivateNotes keeps the report as `report`, drops session_notes when it held notes', () => {
    expect(pn.withoutPrivateNotes({ id: 1, status: 'completed', session_notes: `p${SEP}r`, summary_notes: 'x', report: null }))
      .toEqual({ id: 1, status: 'completed', report: 'r' });
    expect(pn.withoutPrivateNotes({ status: 'completed', session_notes: 'p' })).toEqual({ status: 'completed' });
    expect(pn.withoutPrivateNotes({ status: 'booked', session_notes: 'booking note' })).toEqual({ status: 'booked', session_notes: 'booking note' });
    expect(pn.withoutPrivateNotes({ status: 'completed', session_notes: 'p' }, { flag: true })).toEqual({ status: 'completed', has_private_notes: true });
    expect(pn.withoutPrivateNotes({ status: 'booked', session_notes: null, summary_notes: null }, { flag: true })).toEqual({ status: 'booked', session_notes: null, has_private_notes: false });
  });

  test('finance: no feedback or client_feedback on a session row; the Edit form\'s summary, session_summary, report stay', () => {
    const out = pn.withoutPrivateNotes({ id: 1, scheduled_date: 'd', summary: 's', session_summary: 's', report: 'r', feedback: 'f', client_feedback: 'f', price: 1 }, { finance: true, staff: true });
    expect(out).toEqual({ id: 1, scheduled_date: 'd', summary: 's', session_summary: 's', report: 'r', price: 1 });
    // a dashboard's own `summary` object is not a session row
    expect(pn.deepWithoutPrivateNotes({ summary: { total: 3 } }, { finance: true })).toEqual({ summary: { total: 3 } });
  });

  test('deep: nested rows at any depth; dates and non-session objects untouched', () => {
    const when = new Date('2026-01-01T00:00:00Z');
    const body = { success: true, data: { when, sessions: [{ id: 1, status: 'completed', session_notes: 'p', client: { name: 'n' } }] } };
    const out = pn.deepWithoutPrivateNotes(body);
    expect(out.data.sessions[0]).toEqual({ id: 1, status: 'completed', client: { name: 'n' } });
    expect(out.data.when).toBe(when);
  });

  test('staff answers: session_notes is what staff saw minus the private notes (SB-05 hold)', () => {
    expect(pn.withoutPrivateNotes({ status: 'completed', session_notes: `p${SEP}r`, summary_notes: 'x', report: 'r' }, { staff: true }))
      .toEqual({ status: 'completed', session_notes: 'r', report: 'r' });
    expect(pn.withoutPrivateNotes({ status: 'completed', session_notes: `p${SEP}` }, { staff: true })).toEqual({ status: 'completed', session_notes: '' });
    expect(pn.withoutPrivateNotes({ status: 'completed', session_notes: 'p' }, { staff: true })).toEqual({ status: 'completed', session_notes: '' });
    // a report-only completion stored the report alone: it is the report, shown as it is
    expect(pn.withoutPrivateNotes({ status: 'completed', session_notes: 'r', report: 'r' }, { staff: true })).toEqual({ status: 'completed', session_notes: 'r', report: 'r' });
    expect(pn.withoutPrivateNotes({ status: 'booked', session_notes: `p${SEP}r2` }, { staff: true })).toEqual({ status: 'booked', session_notes: 'r2', report: 'r2' });
    expect(pn.withoutPrivateNotes({ status: 'booked', session_notes: 'booking note' }, { staff: true })).toEqual({ status: 'booked', session_notes: 'booking note' });
    expect(pn.withoutPrivateNotes({ status: 'booked', session_notes: null }, { staff: true })).toEqual({ status: 'booked', session_notes: null });
  });

  test('staffEditedSessionNotes: private notes untouched + separator + the new text; empty keeps', () => {
    expect(pn.staffEditedSessionNotes({ status: 'completed', session_notes: `p${SEP}r` }, 'new')).toBe(`p${SEP}new`);
    expect(pn.staffEditedSessionNotes({ status: 'completed', session_notes: 'p' }, 'new')).toBe(`p${SEP}new`);
    expect(pn.staffEditedSessionNotes({ status: 'completed', session_notes: 'r', report: 'r' }, 'new')).toBe('new');
    expect(pn.staffEditedSessionNotes({ status: 'completed', session_notes: `p${SEP}r` }, '  ')).toBeUndefined();
    expect(pn.staffEditedSessionNotes({ status: 'completed', session_notes: `p${SEP}r` }, null)).toBeUndefined();
  });

  test('composeSessionNotes: notes, separator, report; either alone', () => {
    expect(pn.composeSessionNotes('n', 'r')).toBe(`n${SEP}r`);
    expect(pn.composeSessionNotes('', 'r')).toBe('r');
    expect(pn.composeSessionNotes('n', '')).toBe('n');
    expect(pn.composeSessionNotes('', '')).toBeNull();
  });
});

describe('no staff save wipes a therapist\'s notes', () => {
  test('admin edit of a completed session sending session_notes: stored notes unchanged, other fields saved', async () => {
    const res = await as('put', `/api/admin/sessions/${S.done}`, ADMIN, 'admin', { session_notes: '', notes: 'booking note 2' });
    expect(res.status).toBe(200);
    expect(row(S.done).session_notes).toBe(`PRIV note${SEP}RPT report`);
    expect(row(S.done).notes).toBe('booking note 2');
  });

  test('finance edit of a completed session sending session_notes: the stored report part stays', async () => {
    const res = await as('put', `/api/finance/sessions/${S.done}`, FINANCE, 'finance', { session_notes: 'RPT edited', status_was: 'completed' });
    expect([res.status, res.body.code]).toEqual([409, 'TEXT_ALREADY_STORED']);
    expect(row(S.done).session_notes).toBe(`PRIV note${SEP}RPT report`);
    expect(JSON.stringify(res.body)).not.toMatch(/PRIV/);
  });

  test('admin edit sending back the report part unchanged (the Edit form\'s round trip): stored notes unchanged', async () => {
    const got = await as('get', `/api/admin/sessions/${S.done}`, ADMIN, 'admin');
    expect(got.status).toBe(200);
    const shown = JSON.stringify(got.body);
    expect(shown).not.toMatch(/PRIV/);
    expect(shown).toMatch(/"session_notes":"RPT report"/);
    const res = await as('put', `/api/admin/sessions/${S.done}`, ADMIN, 'admin', { session_notes: 'RPT report', summary: 'SUM' });
    expect(res.status).toBe(200);
    expect(row(S.done).session_notes).toBe(`PRIV note${SEP}RPT report`);
  });

  test('operations edit of a reverted session\'s report part: private notes kept', async () => {
    const res = await as('put', `/api/admin/sessions/${S.sep}`, ADMIN, 'operations', { session_notes: 'RPT ops wrote' });
    expect(res.status).toBe(200);
    expect(row(S.sep).session_notes).toBe(`PRIV reverted${SEP}RPT ops wrote`);
  });

  test('a reverted session whose notes hold the therapist\'s notes and report: unchanged', async () => {
    const res = await as('put', `/api/admin/sessions/${S.sep}`, ADMIN, 'admin', { session_notes: '' });
    expect(res.status).toBe(200);
    expect(row(S.sep).session_notes).toBe(`PRIV reverted${SEP}RPT reverted`);
  });

  test('a booked session\'s booking notes: staff still edit them (today)', async () => {
    const res = await as('put', `/api/admin/sessions/${S.booked}`, ADMIN, 'admin', { session_notes: 'new booking note' });
    expect(res.status).toBe(200);
    expect(row(S.booked).session_notes).toBe('new booking note');
  });

  test('admin completion with an empty summary_notes: stored private notes unchanged', async () => {
    const res = await as('post', `/api/admin/sessions/${S.sn}/complete`, ADMIN, 'admin', { summary: 'SUM new', report: 'RPT new', summary_notes: '' });
    expect(res.status).toBe(200);
    expect(row(S.sn)).toMatchObject({ status: 'completed', summary_notes: 'PRIV summary notes', report: 'RPT new' });
    expect(JSON.stringify(res.body)).not.toMatch(/PRIV/);
  });

  test('admin completion with summary_notes: written, as today, and not echoed back', async () => {
    const res = await as('post', `/api/admin/sessions/${S.booked}/complete`, ADMIN, 'admin', { summary: 'S', report: 'R', summary_notes: 'PRIV staff written' });
    expect(res.status).toBe(200);
    expect(row(S.booked).summary_notes).toBe('PRIV staff written');
    expect(JSON.stringify(res.body)).not.toMatch(/PRIV/);
  });
});

describe('private notes that stand alone, once the session is no longer completed', () => {
  const PAY = id(41);
  const stored = (sid) => fake.table('sessions').find((s) => s.id === sid);
  const url = `/api/admin/sessions/${S.done}`;
  const webhook = async (payment) => {
    const body = JSON.stringify({ event: 'payment.refunded', payload: { payment: { entity: payment } } });
    return request(srv).post('/api/payment/webhook').set('Content-Type', 'application/json')
      .set('x-razorpay-signature', require('./support/journeyApp.cjs').webhookSignature(body)).send(body);
  };
  const WAYS = [
    ['put on hold', 'on_hold', () => as('patch', `${url}/cancel-only`, ADMIN, 'admin')],
    ['cancelled with a refund', 'cancelled', () => as('patch', `${url}/cancel-refund`, ADMIN, 'admin')],
    ['cancelled with a refund, one of a package', 'cancelled', () => {
      Object.assign(stored(S.done), { package_id: id(31), package_group_id: id(32), package_session_number: 1 });
      fake.table('packages').push({ id: id(31), psychologist_id: THERAPIST, package_type: 'package', session_count: 3, price: 3000 });
      return as('patch', `${url}/cancel-refund`, ADMIN, 'admin');
    }],
    ['edited by staff', 'booked', () => as('put', url, ADMIN, 'admin', { status: 'booked' })],
    ['edited by finance', 'cancelled', () => as('put', `/api/finance/sessions/${S.done}`, FINANCE, 'finance', { status: 'cancelled' })],
    ['edited by its therapist', 'no_show', () => as('put', `/api/psychologists/sessions/${S.done}`, THERAPIST, 'psychologist', { status: 'no_show' })],
    ['a completion that is undone', 'booked', () => {
      fake.table('audit_logs').push({
        id: id(51), resource: 'session', resource_id: S.done, action: 'RECORD_CHANGED', user_id: ADMIN, timestamp: new Date().toISOString(),
        details: { field: 'status', from: 'booked', to: 'completed', undoable: true, via: 'complete', commission_id: null }, 'details->>field': 'status',
      });
      return as('post', `${url}/revert`, ADMIN, 'admin', { field: 'status', to: 'booked' });
    }],
    ['refunded in Razorpay itself', 'refunded', () => webhook({ id: 'pay_1' })],
    ['refunded in Razorpay itself, known by its order', 'refunded', () => webhook({ order_id: 'order_1' })],
  ];

  test.each(WAYS)('%s: they stay private', async (_way, status, go) => {
    Object.assign(stored(S.done), { session_notes: 'PRIV alone', report: null, summary: null, scheduled_date: '2027-01-20' });
    fake.table('payments').push({ id: PAY, session_id: S.done, client_id: CLIENT, amount: 1000, status: 'success', razorpay_payment_id: 'pay_1', razorpay_order_id: 'order_1' });
    const res = await go();
    expect([res.status, res.body.success]).toEqual([200, true]);
    expect(row(S.done)).toMatchObject({ status, session_notes: `PRIV alone${SEP}` });
    globalCache.clear();
    const seen = [
      res, await as('get', url, ADMIN, 'admin'), await as('get', `/api/clients/sessions/${S.done}`, CLIENT_USER, 'client'),
      await as('get', '/api/clients/sessions?limit=20', CLIENT_USER, 'client'),
    ];
    expect(seen.slice(1).map((r) => r.status)).toEqual([200, 200, 200]);
    seen.forEach((r) => expect(JSON.stringify(r.body)).not.toMatch(/PRIV/));
  });

  test('a booking note, and the notes of a session that stays completed, are left as they are', async () => {
    expect((await as('patch', `/api/admin/sessions/${S.booked}/cancel-only`, ADMIN, 'admin')).status).toBe(200);
    expect(row(S.booked)).toMatchObject({ status: 'on_hold', session_notes: 'booking note' });
    stored(S.done).session_notes = 'PRIV alone';
    expect((await as('put', url, ADMIN, 'admin', { status: 'completed', notes: 'x' })).status).toBe(200);
    expect(row(S.done).session_notes).toBe('PRIV alone');
  });
});
