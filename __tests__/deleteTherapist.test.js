/**
 * Deleting a therapist (DELETE /api/admin/psychologists/:id, story 5.3), through the real server.js: refused, with
 * nothing deleted, while clients have something with them, or when that cannot be read (utils/therapistInUse.js).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})); srv = await listen(app); });
afterAll(async () => { await close(srv); jest.restoreAllMocks(); });

const id = (n) => `0e550000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ADMIN, T, OTHER, ASHA, RAVI, PLAN, THEIRS, BOUGHT, PAID] = [1, 2, 3, 4, 5, 10, 11, 20, 30].map(id);
const ago = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();
const TABLES = ['psychologists', 'packages', 'availability', 'sessions', 'client_packages', 'payments', 'assessment_sessions', 'refund_requests'];
beforeEach(() => fake.reset({
  users: [{ id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true, name: 'Test Admin', password_hash: 'x' }],
  psychologists: [T, OTHER].map((t, i) => ({ id: t, first_name: `T${i}`, last_name: 'T', email: `t${i}@e2e.test`, is_active: true })),
  packages: [{ id: PLAN, psychologist_id: T, name: '3 sessions', package_type: 'package_3', session_count: 3, price: 4200, is_active: true }, { id: THEIRS, psychologist_id: OTHER, package_type: 'package_3', session_count: 3 }],
  availability: [{ id: id(12), psychologist_id: T, date: '2031-01-06', time_slots: ['9:00 AM'] }],
  sessions: [], client_packages: [], payments: [], assessment_sessions: [], refund_requests: [],
}));
let n = 100;
const put = (table, row) => { n += 1; const made = { id: id(n), psychologist_id: T, client_id: ASHA, created_at: ago(1000), ...row }; fake.table(table).push(made); return made; };
/** A package of three with this many sessions done. */
const bought = (done, { purchase = {}, session = {} } = {}) => {
  for (let i = 0; i < done; i += 1) put('sessions', { package_id: PLAN, package_group_id: BOUGHT, session_type: 'package', session_count: 3, status: 'completed', scheduled_date: `2025-01-0${i + 1}`, scheduled_time: '10:00:00', payment_id: PAID, ...session });
  if (purchase) put('client_packages', { id: BOUGHT, package_id: PLAN, total_sessions: 3, package_type: 'package_3', status: 'active', payment_id: PAID, ...purchase });
};
const order = (row) => put('payments', { razorpay_order_id: `order_${n}`, session_id: null, plan_id: null, amount: 4200, status: 'pending', created_at: ago(1), ...row });
const stored = () => JSON.stringify(TABLES.map((t) => fake.rows(t)));
const remove = () => request(srv).delete(`/api/admin/psychologists/${T}`).set('Origin', 'http://localhost:3000')
  .set('Authorization', `Bearer ${jwt.sign({ userId: ADMIN, role: 'admin', iat_ms: Date.now(), jti: `d-${n += 1}` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
const NO = (what) => [409, 'THERAPIST_IN_USE', `This therapist can’t be deleted. Nothing was deleted: ${what}. You can offboard the therapist on the People page instead.`];
const SESSIONS = '1 client still has paid sessions left';
const PAYMENT = '1 payment of the last 24 hours is not finished';
const CREDIT = '1 client has paid and not booked yet';
const credit = (row) => order({ razorpay_payment_id: `pay_${n}`, created_at: ago(5000), ...row });
const AHEAD = { status: 'booked', session_type: 'individual', scheduled_date: '2031-01-06', scheduled_time: '10:00:00' };

test.each([
  ['2 of 3 sessions left, none booked', () => bought(1), SESSIONS],
  ['none used yet', () => bought(0), SESSIONS],
  ['a cancelled one that gives its place back', () => { bought(3); fake.table('sessions')[0].status = 'cancelled'; }, SESSIONS],
  ['a purchase that names only the plan', () => bought(1, { purchase: { psychologist_id: null }, session: { package_group_id: null } }), SESSIONS],
  ['a package from the old system, without a purchase', () => bought(2, { purchase: null }), SESSIONS],
  ['the same without a plan', () => bought(2, { purchase: null, session: { package_id: null } }), SESSIONS],
  ['a second purchase of the same plan', () => { bought(3); put('client_packages', { package_id: PLAN, total_sessions: 3, status: 'active' }); }, SESSIONS],
  ['a session taken off the calendar, the money kept', () => put('sessions', { status: 'on_hold', session_type: 'individual', scheduled_date: '2025-01-01', scheduled_time: '10:00:00' }), SESSIONS],
  ['two clients', () => { bought(1); put('client_packages', { client_id: RAVI, package_id: PLAN, total_sessions: 3, status: 'active' }); }, '2 clients still have paid sessions left'],
  ['an order that is open', () => order({}), PAYMENT],
  ['an order that failed an hour ago', () => order({ status: 'failed' }), PAYMENT],
  ['paid, and not booked yet', () => order({ status: 'success', created_at: ago(30), completed_at: ago(0.1) }), PAYMENT],
  ['paid long ago, and not booked yet', () => credit({}), CREDIT],
  ['the same an hour ago: named once', () => credit({ created_at: ago(1) }), CREDIT],
  ['the same without an order', () => credit({ razorpay_order_id: null }), CREDIT],
  ['one client twice, and another', () => { credit({}); credit({}); credit({ client_id: RAVI }); }, '2 clients have paid and not booked yet'],
  ['a session ahead', () => put('sessions', AHEAD), '1 session is still ahead, the first on 2031-01-06 at 10:00'],
  ['a moved one', () => put('sessions', { ...AHEAD, status: 'rescheduled' }), '1 session is still ahead, the first on 2031-01-06 at 10:00'],
  ['an assessment ahead', () => put('assessment_sessions', AHEAD), '1 session is still ahead, the first on 2031-01-06 at 10:00'],
  ['all three', () => { put('sessions', AHEAD); put('sessions', { ...AHEAD, scheduled_date: '2031-01-05' }); bought(1); credit({ client_id: RAVI }); order({}); order({}); }, `2 sessions are still ahead, the first on 2031-01-05 at 10:00; ${SESSIONS}; ${CREDIT}; 2 payments of the last 24 hours are not finished`],
])('refused, and nothing is deleted: %s', async (_n, make, what) => {
  make();
  const before = stored();
  const r = await remove();
  expect([r.status, r.body.code, r.body.message]).toEqual(NO(what));
  expect(stored()).toBe(before);
});

test.each([
  ['nothing at all', () => {}],
  ['a package that is used up', () => bought(3)],
  ['a package whose payment went back', () => { bought(1); put('payments', { id: PAID, status: 'refunded' }); }],
  ['a package that has run out', () => bought(1, { purchase: { expires_at: ago(1) } })],
  ['a package that another therapist took over', () => { bought(1, { purchase: null }); bought(1, { purchase: null, session: { psychologist_id: OTHER, scheduled_date: '2025-02-01' } }); }],
  ['an order of the day before yesterday that nobody paid', () => { order({ created_at: ago(25) }); order({ created_at: ago(20000), status: 'failed' }); }],
  ['a payment that led to a session, and one to a refund', () => {
    const [a, b] = [order({ status: 'success', completed_at: ago(1) }), order({ status: 'success', completed_at: ago(1) })];
    put('sessions', { status: 'completed', scheduled_date: '2025-01-01', scheduled_time: '10:00:00', payment_id: a.id }); put('refund_requests', { payment_id: b.id, status: 'refunded' });
  }],
  ['a credit that has its session, and one whose money goes back', () => {
    const [a, b] = [credit({}), credit({ created_at: ago(1) })];
    put('sessions', { status: 'completed', scheduled_date: '2025-01-01', scheduled_time: '10:00:00', payment_id: a.id }); put('refund_requests', { payment_id: b.id, status: 'pending', slot_taken: true });
  }],
  ['a credit with another therapist', () => credit({ psychologist_id: OTHER })],
  ['what belongs to another therapist', () => { put('client_packages', { psychologist_id: OTHER, package_id: THEIRS, total_sessions: 3, status: 'active' }); order({ psychologist_id: OTHER }); put('sessions', { ...AHEAD, psychologist_id: OTHER }); }],
])('deleted: %s', async (_n, make) => {
  make();
  const r = await remove();
  expect([r.status, r.body.message]).toEqual([200, 'Psychologist deleted successfully']);
  expect(fake.rows('psychologists').map((t) => t.id)).toEqual([OTHER]);
});

test.each(['sessions', 'client_packages', 'packages', 'payments', 'assessment_sessions', 'rpc:purchase_refunded'])('%s cannot be read: nothing is deleted', async (table) => {
  bought(1);
  const before = stored();
  fake.failNext(table, table.startsWith('rpc') ? 'rpc' : 'select', { code: '57014', message: 'made up' });
  const r = await remove();
  expect([r.status, r.body.code, r.body.message]).toEqual([500, 'THERAPIST_NOT_CHECKED', 'It could not be checked whether clients still have sessions with this therapist, so nothing was deleted. Please try again.']);
  expect(stored()).toBe(before);
});

test('the profile cannot be deleted: the plans and the free times are still there', async () => {
  const before = stored();
  fake.failNext('psychologists', 'delete', { code: '57014', message: 'made up' });
  expect((await remove()).status).toBe(500);
  expect(stored()).toBe(before);
});
