/**
 * Story 3.14 (R3; A3, A4, B2, B4): the reads the 12 Dec booking and account screens need.
 *
 *   requirement 2  GET /api/clients/packages answers each pack with validity_days (integer or
 *                  null) and valid_until (ISO or null) beside today's keys; the packages reads the
 *                  booking uses (GET /api/clients/psychologists/:id/packages and
 *                  GET /api/public/psychologists/:id/packages) answer validity_days;
 *                  PUT /api/admin/psychologists/:id saves a package's validity_days (1–730, empty
 *                  → null, anything else 400, nothing changed). A pack past valid_until is
 *                  answered as before (shown, not enforced).
 *   requirement 3  GET /api/clients/refunds: each refund carries payment_method (lower case or
 *                  null) and paid_at (paid_at, else completed_at, ISO, or null), read through the
 *                  refund's payment_id, else its session's payment; never another client's.
 *   requirement 4  the client's own session reads carry booking_for ({ name, relationship, age }
 *                  or null); staff and therapist answers do not (held).
 *   requirement 5  GET /api/public/tax → { success: true, data: { mode, ratePercent } }.
 *
 * The real server.js app on the in-memory fake Supabase (support/fakeSupabase.cjs). No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  srv = await listen(app);
});
afterAll(() => { jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');

const id = (n) => `03140000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = { admin: id(1), operations: id(2), client: id(3), other: id(4), therapist: id(5) };
const CLIENT = id(10);
const OTHER_CLIENT = id(11);
const PKG = { valid: id(20), none: id(21), unmigrated: id(22) };
const CP = { valid: id(30), none: id(31), expired: id(32) };
const SES = { forOther: id(40), myself: id(41), unmigrated: id(42), refundedViaSession: id(43), otherClient: id(44), viaPaymentSession: id(45) };
const PAYM = { upi: id(50), card: id(51), bare: id(52), other: id(53), bySession: id(54) };
const REF = { viaPayment: id(60), viaSession: id(61), bare: id(62), other: id(63), viaPaymentSession: id(64), none: id(65) };
const FOR = { name: 'Amma Test', relationship: 'Mother', age: 58 };

function seed() {
  fake.reset({
    users: [
      { id: P.admin, email: 'admin-3-14@e2e.test', role: 'admin', is_active: true, name: 'Admin' },
      { id: P.operations, email: 'ops-3-14@e2e.test', role: 'operations', is_active: true, name: 'Ops' },
      { id: P.client, email: 'client-3-14@e2e.test', role: 'client', is_active: true, name: 'Client' },
      { id: P.other, email: 'other-3-14@e2e.test', role: 'client', is_active: true, name: 'Other' },
    ],
    clients: [
      { id: CLIENT, user_id: P.client, first_name: 'Client', last_name: 'One' },
      { id: OTHER_CLIENT, user_id: P.other, first_name: 'Other', last_name: 'Two' },
    ],
    psychologists: [{ id: P.therapist, first_name: 'Tara', last_name: 'T', email: 't-3-14@e2e.test', is_active: true, shown_on_site: true, individual_session_price: 1500 }],
    packages: [
      { id: PKG.valid, psychologist_id: P.therapist, package_type: 'package_3', session_count: 3, price: 4000, name: '3 sessions', validity_days: 90 },
      { id: PKG.none, psychologist_id: P.therapist, package_type: 'package_4', session_count: 4, price: 5000, name: '4 sessions', validity_days: null },
      // A database before 0049: no validity_days column at all.
      { id: PKG.unmigrated, psychologist_id: P.therapist, package_type: 'package_6', session_count: 6, price: 7000, name: '6 sessions' },
    ],
    client_packages: [
      {
        id: CP.valid, client_id: CLIENT, psychologist_id: P.therapist, package_id: PKG.valid, package_type: 'package_3', total_sessions: 3,
        remaining_sessions: 2, status: 'active', purchased_at: '2026-12-13T10:00:00+00:00', validity_days: 90, valid_until: '2027-03-13T10:00:00+00:00',
      },
      {
        id: CP.none, client_id: CLIENT, psychologist_id: P.therapist, package_id: PKG.none, package_type: 'package_4', total_sessions: 4,
        remaining_sessions: 4, status: 'active', purchased_at: '2026-12-12T10:00:00+00:00',
      },
      {
        id: CP.expired, client_id: CLIENT, psychologist_id: P.therapist, package_id: PKG.valid, package_type: 'package_3', total_sessions: 3,
        remaining_sessions: 3, status: 'active', purchased_at: '2026-01-01T10:00:00+00:00', validity_days: 30, valid_until: '2026-01-31T10:00:00+00:00',
      },
    ],
    sessions: [
      { id: SES.forOther, client_id: CLIENT, psychologist_id: P.therapist, status: 'booked', scheduled_date: '2027-01-10', scheduled_time: '10:00:00', price: 1500, payment_id: PAYM.upi, booking_for: FOR },
      { id: SES.myself, client_id: CLIENT, psychologist_id: P.therapist, status: 'booked', scheduled_date: '2027-01-11', scheduled_time: '10:00:00', price: 1500, booking_for: null },
      { id: SES.unmigrated, client_id: CLIENT, psychologist_id: P.therapist, status: 'completed', scheduled_date: '2026-11-01', scheduled_time: '10:00:00', price: 1500 },
      { id: SES.refundedViaSession, client_id: CLIENT, psychologist_id: P.therapist, status: 'refunded', scheduled_date: '2026-11-02', scheduled_time: '10:00:00', price: 1500, payment_id: PAYM.card },
      { id: SES.viaPaymentSession, client_id: CLIENT, psychologist_id: P.therapist, status: 'refunded', scheduled_date: '2026-11-03', scheduled_time: '10:00:00', price: 1500 },
      { id: SES.otherClient, client_id: OTHER_CLIENT, psychologist_id: P.therapist, status: 'refunded', scheduled_date: '2026-11-04', scheduled_time: '10:00:00', price: 1500, payment_id: PAYM.other, booking_for: { name: 'Someone', relationship: 'Son', age: 9 } },
    ],
    payments: [
      { id: PAYM.upi, client_id: CLIENT, session_id: SES.forOther, amount: 1500, status: 'refunded', payment_method: 'UPI', paid_at: '2026-12-01T05:30:00+00:00', completed_at: '2026-12-01T05:31:00+00:00' },
      { id: PAYM.card, client_id: CLIENT, session_id: SES.refundedViaSession, amount: 1500, status: 'refunded', payment_method: 'card', paid_at: null, completed_at: '2026-11-01T04:00:00+00:00' },
      { id: PAYM.bare, client_id: CLIENT, session_id: null, amount: 1500, status: 'refunded', payment_method: null, paid_at: null, completed_at: null },
      { id: PAYM.other, client_id: OTHER_CLIENT, session_id: SES.otherClient, amount: 1500, status: 'refunded', payment_method: 'netbanking', paid_at: '2026-10-01T00:00:00+00:00' },
      { id: PAYM.bySession, client_id: CLIENT, session_id: SES.viaPaymentSession, amount: 1500, status: 'refunded', payment_method: 'wallet', paid_at: '2026-11-03T03:00:00Z' },
    ],
    refund_requests: [
      { id: REF.viaPayment, source: 'client', razorpay_payment_id: 'pay_viaPayment', client_id: CLIENT, session_id: SES.forOther, payment_id: PAYM.upi, status: 'refunded', currency: 'INR', amount_paid: 1500, amount_suggested: 1500, amount_refunded: 1500, reason: 'r1', failure_reason: null, created_at: '2026-12-05T00:00:00Z', updated_at: '2026-12-05T00:00:00Z', decided_at: null, refunded_at: '2026-12-06T00:00:00Z' },
      { id: REF.viaSession, source: 'client', razorpay_payment_id: 'pay_viaSession', client_id: CLIENT, session_id: SES.refundedViaSession, payment_id: null, status: 'pending', currency: 'INR', amount_paid: 1500, amount_suggested: 1000, amount_refunded: null, reason: 'r2', failure_reason: null, created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z', decided_at: null, refunded_at: null },
      { id: REF.bare, source: 'client', razorpay_payment_id: 'pay_bare', client_id: CLIENT, session_id: null, payment_id: PAYM.bare, status: 'pending', currency: 'INR', amount_paid: 1500, amount_suggested: 1500, amount_refunded: null, reason: 'r3', failure_reason: null, created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z', decided_at: null, refunded_at: null },
      { id: REF.viaPaymentSession, source: 'client', razorpay_payment_id: 'pay_viaPaymentSession', client_id: CLIENT, session_id: SES.viaPaymentSession, payment_id: null, status: 'pending', currency: 'INR', amount_paid: 1500, amount_suggested: 1500, amount_refunded: null, reason: 'r4', failure_reason: null, created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z', decided_at: null, refunded_at: null },
      { id: REF.none, source: 'client', razorpay_payment_id: 'pay_none', client_id: CLIENT, session_id: null, payment_id: null, status: 'pending', currency: 'INR', amount_paid: 0, amount_suggested: 0, amount_refunded: null, reason: 'r5', failure_reason: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', decided_at: null, refunded_at: null },
      // Another client's refund: its payment's method must never reach this client.
      { id: REF.other, source: 'client', razorpay_payment_id: 'pay_other', client_id: OTHER_CLIENT, session_id: SES.otherClient, payment_id: PAYM.other, status: 'refunded', currency: 'INR', amount_paid: 1500, amount_suggested: 1500, amount_refunded: 1500, reason: 'r6', failure_reason: null, created_at: '2026-12-07T00:00:00Z', updated_at: '2026-12-07T00:00:00Z', decided_at: null, refunded_at: null },
    ],
    audit_logs: [],
  });
}

beforeEach(() => { globalCache.clear(); seed(); delete process.env.GST_MODE; delete process.env.GST_RATE_PERCENT; });
afterAll(() => { delete process.env.GST_MODE; delete process.env.GST_RATE_PERCENT; });

const ROLE_OF = { therapist: 'psychologist', other: 'client' };
const tokens = {};
const tokenOf = (who) => {
  if (!tokens[who]) tokens[who] = jwt.sign({ userId: P[who], role: ROLE_OF[who] || who, iat_ms: Date.now(), jti: `${who}-3-14` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  return tokens[who];
};
let ip = 0;
function call(method, path, who) {
  let r = request(srv)[method](path).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000');
  if (who) r = r.set('Authorization', `Bearer ${tokenOf(who)}`);
  return r;
}

// ── requirement 2: pack validity ───────────────────────────────────────────────────────────
describe('requirement 2: GET /api/clients/packages answers validity_days and valid_until', () => {
  it('beside today\'s keys: integer / ISO for a pack with validity, null / null for one without', async () => {
    const res = await call('get', '/api/clients/packages', 'client');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.data.clientPackages.map((p) => [p.id, p]));
    expect(byId[CP.valid]).toMatchObject({ validity_days: 90, valid_until: '2027-03-13T10:00:00.000Z', total_sessions: 3, status: 'active', currency: 'INR' });
    expect(byId[CP.none]).toMatchObject({ validity_days: null, valid_until: null, total_sessions: 4 });
    ['completed_sessions', 'remaining_sessions', 'remaining_sessions_for_booking', 'package', 'psychologist'].forEach((k) => expect(byId[CP.valid]).toHaveProperty(k));
  });

  it('a pack past valid_until is answered as before: nothing refuses, expires or changes it', async () => {
    const res = await call('get', '/api/clients/packages', 'client');
    const expired = res.body.data.clientPackages.find((p) => p.id === CP.expired);
    expect(expired).toMatchObject({ validity_days: 30, valid_until: '2026-01-31T10:00:00.000Z', status: 'active', remaining_sessions: 3 });
    expect(fake.rows('client_packages').find((p) => p.id === CP.expired)).toMatchObject({ status: 'active', remaining_sessions: 3 });
  });
});

describe('requirement 2: the packages reads the booking uses answer validity_days', () => {
  const check = (packages) => {
    const byId = Object.fromEntries(packages.map((p) => [p.id, p]));
    expect(byId[PKG.valid].validity_days).toBe(90);
    expect(byId[PKG.none].validity_days).toBeNull();
    expect(byId[PKG.unmigrated].validity_days).toBeNull(); // before 0049: null, not missing
    expect(byId[PKG.valid]).toMatchObject({ price: 4000, session_count: 3, package_type: 'package_3' });
  };

  it('GET /api/clients/psychologists/:id/packages', async () => {
    const res = await call('get', `/api/clients/psychologists/${P.therapist}/packages`, 'client');
    expect(res.status).toBe(200);
    check(res.body.data.packages);
  });

  it('GET /api/public/psychologists/:id/packages', async () => {
    const res = await call('get', `/api/public/psychologists/${P.therapist}/packages`);
    expect(res.status).toBe(200);
    check(res.body.data.packages);
  });
});

describe('requirement 2: PUT /api/admin/psychologists/:id saves a package\'s validity_days', () => {
  const pkg = (pid) => fake.rows('packages').find((p) => p.id === pid);
  const body = (validity) => ({ packages: [{ id: PKG.valid, name: '3 sessions', price: 4000, sessions: 3, validity_days: validity }] });

  it.each([
    [120, 120],
    ['45', 45],
    [1, 1],
    [730, 730],
    ['', null],
    [null, null],
  ])('%p → %p', async (input, stored) => {
    const res = await call('put', `/api/admin/psychologists/${P.therapist}`, 'admin').send(body(input));
    expect(res.status).toBe(200);
    expect(pkg(PKG.valid).validity_days).toBe(stored);
  });

  it('a new package row takes it too', async () => {
    const res = await call('put', `/api/admin/psychologists/${P.therapist}`, 'admin')
      .send({ packages: [{ id: 'pkg-new-1', name: '8 sessions', price: 9000, sessions: 8, validity_days: 180 }] });
    expect(res.status).toBe(200);
    expect(fake.rows('packages').find((p) => p.session_count === 8)).toMatchObject({ validity_days: 180, price: 9000 });
  });

  it('a package sent without validity_days keeps the stored one (older forms)', async () => {
    const res = await call('put', `/api/admin/psychologists/${P.therapist}`, 'admin')
      .send({ packages: [{ id: PKG.valid, name: '3 sessions', price: 4100, sessions: 3 }] });
    expect(res.status).toBe(200);
    expect(pkg(PKG.valid)).toMatchObject({ validity_days: 90, price: 4100 });
  });

  it.each([0, 731, -3, 1.5, '12.5', 'ninety', true, {}, [90]])('refuses %p with 400 and changes nothing', async (input) => {
    const res = await call('put', `/api/admin/psychologists/${P.therapist}`, 'admin')
      .send({ first_name: 'Changed', packages: [{ id: PKG.valid, name: '3 sessions', price: 4100, sessions: 3, validity_days: input }] });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'INVALID_THERAPIST_FIELD', field: 'validity_days' });
    expect(res.body.message).toBe('Validity must be a whole number of days from 1 to 730, or empty.');
    expect(pkg(PKG.valid)).toMatchObject({ validity_days: 90, price: 4000 });
    expect(fake.rows('psychologists')[0].first_name).toBe('Tara');
  });
});

// ── requirement 3: refunds answer the payment's method and time ───────────────────────────
describe('requirement 3: GET /api/clients/refunds carries payment_method and paid_at', () => {
  it('through the refund\'s payment, else its session\'s payment; lower case; paid_at else completed_at; else null', async () => {
    const res = await call('get', '/api/clients/refunds', 'client');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.data.refunds.map((r) => [r.id, r]));
    expect(byId[REF.viaPayment]).toMatchObject({ payment_method: 'upi', paid_at: '2026-12-01T05:30:00.000Z' });
    expect(byId[REF.viaSession]).toMatchObject({ payment_method: 'card', paid_at: '2026-11-01T04:00:00.000Z' }); // sessions.payment_id; completed_at
    expect(byId[REF.viaPaymentSession]).toMatchObject({ payment_method: 'wallet', paid_at: '2026-11-03T03:00:00.000Z' }); // payments.session_id
    expect(byId[REF.bare]).toMatchObject({ payment_method: null, paid_at: null });
    expect(byId[REF.none]).toMatchObject({ payment_method: null, paid_at: null });
  });

  it('never answers another client\'s refund or payment', async () => {
    const res = await call('get', '/api/clients/refunds', 'client');
    expect(res.body.data.refunds.map((r) => r.id)).not.toContain(REF.other);
    expect(JSON.stringify(res.body)).not.toMatch(/netbanking/);
    const other = await call('get', '/api/clients/refunds', 'other');
    expect(other.body.data.refunds.map((r) => r.id)).toEqual([REF.other]);
    expect(other.body.data.refunds[0]).toMatchObject({ payment_method: 'netbanking', paid_at: '2026-10-01T00:00:00.000Z' });
  });

  it('changes no other key: today\'s fields as they were, and no payment_id added', async () => {
    const res = await call('get', '/api/clients/refunds', 'client');
    const seeded = Object.fromEntries(fake.rows('refund_requests').map((r) => [r.id, r]));
    res.body.data.refunds.forEach((r) => {
      const { payment_method: _m, paid_at: _p, session, ...rest } = r;
      expect(r).not.toHaveProperty('payment_id');
      const { payment_id: _pid, razorpay_payment_id: _rzp, source: _source, ...stored } = seeded[r.id];
      expect(rest).toEqual(stored);
      if (r.session_id) expect(session).toMatchObject({ id: r.session_id });
    });
  });
});

// ── requirement 4: who a session is for, on the client's own reads only ───────────────────
describe('requirement 4: booking_for on the client\'s session reads', () => {
  it('GET /api/clients/sessions: { name, relationship, age } or null on every session', async () => {
    const res = await call('get', '/api/clients/sessions?limit=50', 'client');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.data.sessions.map((s) => [s.id, s]));
    expect(byId[SES.forOther].booking_for).toEqual(FOR);
    expect(byId[SES.myself].booking_for).toBeNull();
    expect(byId[SES.unmigrated].booking_for).toBeNull(); // no column yet: null, not missing
  });

  it('GET /api/clients/sessions?status=upcoming', async () => {
    const res = await call('get', '/api/clients/sessions?status=upcoming&limit=50', 'client');
    const byId = Object.fromEntries(res.body.data.sessions.map((s) => [s.id, s]));
    expect(byId[SES.forOther].booking_for).toEqual(FOR);
    expect(byId[SES.myself].booking_for).toBeNull();
  });

  it('GET /api/clients/sessions/:id', async () => {
    const a = await call('get', `/api/clients/sessions/${SES.forOther}`, 'client');
    expect(a.status).toBe(200);
    expect(a.body.data.booking_for).toEqual(FOR);
    const b = await call('get', `/api/clients/sessions/${SES.unmigrated}`, 'client');
    expect(b.body.data.booking_for).toBeNull();
  });

  it('staff and therapist answers do not carry it (held: the story\'s Notes)', async () => {
    const admin = await call('get', `/api/admin/sessions/${SES.forOther}`, 'admin');
    expect(admin.status).toBe(200);
    expect(JSON.stringify(admin.body)).toMatch(SES.forOther);
    expect(JSON.stringify(admin.body)).not.toMatch(/booking_for|Amma/);
    const ops = await call('get', `/api/admin/sessions/${SES.forOther}`, 'operations');
    expect(JSON.stringify(ops.body)).not.toMatch(/booking_for|Amma/);
    const therapist = await call('get', '/api/psychologists/sessions', 'therapist');
    expect(therapist.status).toBe(200);
    expect(JSON.stringify(therapist.body)).toMatch(SES.forOther);
    expect(JSON.stringify(therapist.body)).not.toMatch(/booking_for|Amma/);
  });
});

// ── requirement 5: the public GST read ─────────────────────────────────────────────────────
describe('requirement 5: GET /api/public/tax', () => {
  it('answers GST off by default', async () => {
    const res = await call('get', '/api/public/tax');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { mode: 'off', ratePercent: 0 } });
  });

  it('answers the mode and rate the order will charge, cached like the other public reads', async () => {
    process.env.GST_MODE = 'added';
    process.env.GST_RATE_PERCENT = '18';
    const res = await call('get', '/api/public/tax');
    expect(res.body).toEqual({ success: true, data: { mode: 'added', ratePercent: 18 } });
    expect(res.headers['x-cache']).toBe('MISS');
    expect((await call('get', '/api/public/tax')).headers['x-cache']).toBe('HIT');
  });

  it('needs no sign-in', async () => {
    process.env.GST_MODE = 'included';
    const res = await request(srv).get('/api/public/tax');
    expect(res.body.data).toEqual({ mode: 'included', ratePercent: 18 });
  });
});
