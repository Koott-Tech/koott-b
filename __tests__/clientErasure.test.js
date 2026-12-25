/**
 * What a deleted client leaves outside the database (story 5.8, jobs/clientErasureJob.js), and what
 * happens afterwards: a payment that arrives, a session still open in a browser, the automatic tasks.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: async (id) => ({ id, amount: 100000, amount_refunded: 0 }) } })));
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
const fake = require('./support/fakeSupabase.cjs');
const env = require('../config/env');
const meet = require('../utils/meetLinkService');
const sheets = require('../services/therapistSheets');
const { runClientErasure, FOR_A_PERSON } = require('../jobs/clientErasureJob');

const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
afterAll(() => quiet.forEach((q) => q.mockRestore()));

const team = (n) => `0e2e0000-0000-4000-8000-00000000013${n}`;
const line = (id, kind, what, over = {}) => ({ id, client_id: 'c1', kind, what, tries: 0, needs_person: false, next_try_at: '2026-01-01T00:00:00Z', ...over });
const left = () => fake.rows('client_erasure_work').map((r) => r.id);

describe('the job', () => {
  let calendar;
  let sheet;
  beforeEach(() => {
    fake.reset({ client_erasures: [{ client_id: 'c1', finished_at: null }], teams: [{ id: team(0), name: 'Operations' }], psychologists: [{ id: 't1', google_calendar_credentials: { access_token: 'theirs' } }] });
    calendar = jest.spyOn(meet, 'deleteCalendarEvent').mockResolvedValue({ success: true });
    sheet = jest.spyOn(sheets, 'writeSession').mockResolvedValue({ ok: true });
    process.env.SHEET_WRITING = 'on';
  });
  afterEach(() => { calendar.mockRestore(); sheet.mockRestore(); delete process.env.SHEET_WRITING; });
  const work = (...lines) => { fake.table('client_erasure_work').push(...lines); };

  it('nothing to do: idle', async () => { expect(await runClientErasure()).toEqual({ idle: true }); });

  it('removes files, the files of a task, calendar entries, and writes the sheet again', async () => {
    fake.seedStorage({ 'manual-bookings': { public: false, objects: { 'a proof.pdf': 'x', 'b.pdf': 'x' } }, 'task-files': { public: false, objects: { 'task-1/note.pdf': 'x', 'task-2/note.pdf': 'x' } } });
    work(line(1, 'file', { bucket: 'manual-bookings', key: 'a%20proof.pdf' }), line(2, 'folder', { bucket: 'task-files', key: 'task-1' }), line(3, 'calendar', { event: 'e1', psychologist_id: 't1' }), line(4, 'sheet', { session_id: 's1' }));
    expect(await runClientErasure()).toEqual({ success: true, done: 4 });
    expect([...fake.bucket('manual-bookings').objects.keys()]).toEqual(['b.pdf']);
    expect([...fake.bucket('task-files').objects.keys()]).toEqual(['task-2/note.pdf']);
    expect(calendar).toHaveBeenCalledWith('e1', expect.objectContaining({ access_token: 'theirs' }), { quiet: true });
    expect(sheet).toHaveBeenCalledWith('s1', expect.anything());
    expect(left()).toEqual([]);
    expect(fake.rows('client_erasures')[0].finished_at).not.toBeNull();
  });

  it('one that failed stays, comes later, and does not keep the others', async () => {
    calendar.mockResolvedValueOnce({ success: false, error: 'access_token expired' });
    work(line(1, 'calendar', { event: 'e1' }), line(2, 'calendar', { event: 'e2' }));
    const now = Date.parse('2026-12-24T10:00:00Z');
    expect(await runClientErasure(now)).toMatchObject({ success: false, done: 1 });
    expect(fake.rows('client_erasure_work')).toMatchObject([{ id: 1, tries: 1, needs_person: false, next_try_at: '2026-12-24T10:02:00.000Z' }]);
    expect(fake.rows('client_erasures')[0].finished_at).toBeNull();
    expect(await runClientErasure(now)).toEqual({ idle: true });
    expect(await runClientErasure(now + 121000)).toEqual({ success: true, done: 1 });
    expect(fake.rows('client_erasures')[0].finished_at).not.toBeNull();
  });

  it('after eight tries staff get one task, without anything about the person', async () => {
    calendar.mockResolvedValue({ success: false });
    work(line(1, 'calendar', { event: 'secret-event' }, { tries: FOR_A_PERSON - 1 }));
    await runClientErasure();
    fake.table('client_erasure_work')[0].next_try_at = '2026-01-01T00:00:00Z';
    await runClientErasure();
    const tasks = fake.rows('tasks').filter((t) => String(t.auto_key).startsWith('client_erasure:'));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].title).toBe('1 thing of deleted clients could not be removed outside koott-b. Tell the developer');
    expect(JSON.stringify(tasks)).not.toMatch(/secret-event|"c1"/);
  });

  it('with sheets switched off their rows wait, and are no fault', async () => {
    process.env.SHEET_WRITING = 'off';
    work(line(1, 'sheet', { session_id: 's1' }), line(2, 'calendar', { event: 'e' }));
    expect(await runClientErasure()).toEqual({ success: true, done: 1 });
    expect(left()).toEqual([1]);
    expect(fake.rows('client_erasures')[0].finished_at).toBeNull();
  });
});

describe('a payment that arrives after the deletion', () => {
  const { processPaymentCaptured } = require('../controllers/razorpayWebhookController');
  const notice = () => processPaymentCaptured({ payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 100000, currency: 'INR', status: 'captured' } } }, 'evt', true);
  const seed = (over = {}, client = { erased_at: '2026-12-24T00:00:00Z' }) => fake.reset({
    teams: [{ id: team(1), name: 'Finance' }], clients: [{ id: 'c1', user_id: null, ...client }], slot_locks: [],
    payments: [{ id: 'p1', client_id: 'c1', psychologist_id: null, amount: 1000, status: 'pending', razorpay_order_id: 'order_1', razorpay_params: { notes: {} }, created_at: '2026-12-23T00:00:00Z', ...over }],
  });

  it.each([['a session', {}], ['a plan', { plan_id: 'plan' }], ['one that was given up', { status: 'failed' }]])('%s: one task for Finance, nothing booked, and the notice is taken', async (_, over) => {
    seed(over);
    expect(await notice()).toMatchObject({ closed: true, error: 'LEFT_TO_STAFF' });
    expect(await notice()).toMatchObject({ success: true, alreadyProcessed: true });
    const tasks = fake.rows('tasks');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ auto_key: 'paid-nothing:p1' });
    expect(tasks[0].details).toContain('deleted before the payment arrived');
    expect(fake.rows('payments')[0]).toMatchObject({ status: 'success', razorpay_payment_id: 'pay_1' });
    expect([...fake.rows('sessions'), ...fake.rows('client_packages')]).toEqual([]);
  });

  it('whether the client was deleted could not be read: the notice is not taken, and comes again', async () => {
    seed();
    fake.failNext('clients', 'select', { code: '57014', message: 'timeout' });
    expect((await notice()).closed).toBeFalsy();
    expect(fake.rows('tasks')).toEqual([]);
  });
});

describe('a session still open in a browser', () => {
  const { authenticateToken } = require('../middleware/auth');
  const token = (id) => require('jsonwebtoken').sign({ userId: id, id, role: 'client' }, env.JWT_SECRET, { expiresIn: '1h' });
  const asks = async (id) => {
    let status = null;
    const res = { status(c) { status = c; return this; }, json() { return this; } };
    let went = false;
    await authenticateToken({ headers: { authorization: `Bearer ${token(id)}` }, cookies: {}, get: () => undefined }, res, () => { went = true; });
    return went ? 'in' : status;
  };
  it('a row that is kept for the money lets nobody in; an old client without a login still comes in', async () => {
    fake.reset({ clients: [{ id: 'kept', user_id: null, erased_at: '2026-12-24T00:00:00Z' }, { id: 'old', user_id: null, erased_at: null }], users: [], psychologists: [] });
    expect(await asks('kept')).toBe(401);
    expect(await asks('old')).toBe('in');
  });
});

it('the automatic tasks leave a deleted client alone', async () => {
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const soon = new Date().toISOString();
  const rows = (table, over) => ['gone', 'here'].map((c) => ({ id: `${table}-${c}`, client_id: c, ...over }));
  fake.reset({
    teams: ['Operations', 'Finance', 'HR', 'Marketing', 'Admin'].map((name, i) => ({ id: team(i), name })),
    clients: [{ id: 'gone', erased_at: soon }, { id: 'here', erased_at: null }],
    client_packages: rows('pack', { remaining_sessions: 1, status: 'active', created_at: soon }),
    payments: rows('pay', { status: 'failed', razorpay_order_id: 'o', amount: 10, created_at: soon }),
    sessions: [...rows('missed', { status: 'no_show', scheduled_date: today, updated_at: soon }), ...rows('off', { status: 'cancelled', scheduled_date: today, updated_at: soon })],
  });
  await require('../services/autoTasksService').runAutoTasks();
  const about = fake.rows('tasks').map((t) => t.link_id).filter((id) => /gone|here/.test(String(id)));
  expect(about.filter((id) => id.includes('gone'))).toEqual([]);
  expect(about.length).toBeGreaterThanOrEqual(4);
});

it('the database counts as open what koott-b counts as open: every refund status but the closed ones', () => {
  const sql = require('fs').readFileSync(require('path').join(__dirname, '../supabase/migrations/0080_delete_client.sql'), 'utf8');
  const listed = /'REFUND_OPEN', \(select count\(\*\) from public\.refund_requests r where r\.status in \(([^)]*)\)/.exec(sql)[1];
  expect([...listed.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort()).toEqual([...require('../utils/refunds').OPEN].sort());
});
