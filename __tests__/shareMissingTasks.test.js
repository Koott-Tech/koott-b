/**
 * Story 5.3, follow-up: a held session whose therapist has no share because no rate was found is a
 * task for Finance. The sessions are sold, booked, held and corrected over HTTP, as staff do it. Two
 * runs at once on Postgres: deploy/local-aws/dailyToolsProof.js. Made-up people; nothing leaves the test.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
jest.mock('../utils/emailService', () => require('./support/staffApp.cjs').told('email'));
jest.mock('../utils/whatsapp', () => require('./support/staffApp.cjs').told('whatsapp'));
jest.mock('../utils/meetLinkService', () => require('./support/staffApp.cjs').told('meet'));
jest.mock('../services/sessionReminderService', () => require('./support/staffApp.cjs').told('reminder'));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));

const staff = require('./support/staffApp.cjs');
staff.start(require);
const { fake, IDS, T2, post, put, settle, day } = staff;
const { run } = require('../services/shareMissingTasks');
const { runAutoTasks } = require('../services/autoTasksService');
const { calculateAndRecordCommission } = require('../services/commissionCalculationService');

const FINANCE_TEAM = { id: '0e2e0000-0000-4000-8000-0000000000f1', name: 'Finance' };
const id = (n) => `0e2e0000-0000-4000-8000-00000000a${String(n).padStart(3, '0')}`;
const row = (sid) => fake.table('sessions').find((s) => s.id === sid);
const good = (res) => { expect([res.status, res.body.error || res.body.message]).toEqual([expect.any(Number), expect.anything()]); expect(res.status).toBeLessThan(300); return res.body.data; };
const sell = async (type, date, more = {}) => good(await post('/api/admin/bookings/manual', {
  client_id: IDS.client, psychologist_id: IDS.therapist, session_type: type, scheduled_date: date, scheduled_time: '11:00', amount: 7000, payment_received_date: day(-1), payment_method: 'upi', ...more,
})).id;
const next = async (session_id, date) => { good(await post('/api/admin/bookings/book-package-next-session', { session_id, scheduled_date: date, scheduled_time: '11:00' })); return fake.rows('sessions').at(-1).id; };
const held = async (...ids) => { for (const s of ids) good(await put(`/api/admin/sessions/${s}`, { status: 'completed' })); await settle(); };
const rates = async (body, therapist = IDS.therapist) => good(await put(`/api/finance/commissions/${therapist}`, body, 'finance'));
const type = async (s, amount, wallet) => good(await put(`/api/finance/sessions/${s}/commission`, { session_amount: amount, commission_amount: amount - wallet, doctor_wallet: wallet }, 'finance'));
const tasks = () => fake.rows('tasks').filter((t) => String(t.auto_key).startsWith('no_share:'));
const task = () => { expect(tasks()).toHaveLength(1); return tasks()[0]; };
const daily = () => run(FINANCE_TEAM);
/** A package of 7 of ₹7,000, and Koott's part is entered as all of it, so nothing is left for the therapist. The first two are held; the share of the first is typed. */
const sevens = async (more = {}) => {
  await rates({ commission_amounts: { individual: 400, package: 7000 }, doctor_commission_first_session: 600, doctor_commission_followup: 600 });
  const first = await sell('package_7', day(-3), more);
  const second = await next(first, day(-2));
  await held(first, second);
  await type(first, 1000, 600);
  return [first, second];
};

beforeEach(() => { staff.seed({ teams: [FINANCE_TEAM], tasks: [], doctor_commissions: [], commission_history: [] }); process.env.SHARE_TASKS_SINCE = day(-60); });
afterEach(settle);
afterAll(() => { delete process.env.SHARE_TASKS_SINCE; });

describe('which sessions', () => {
  it("not: a package with Koott's part of it entered: every session has its share, also the ones at ₹0", async () => {
    await rates({ commission_amounts: { individual: 400, package: 700 }, doctor_commission_first_session: 600 });
    const first = await sell('package_7', day(-3));
    await held(first, await next(first, day(-2)));
    expect(await daily()).toBe(0);
    expect(tasks()).toEqual([]);
  });

  it('a package without a plan: the next session at ₹0 is a task for Finance, and the rate closes it', async () => {
    const [, second] = await sevens();
    expect(await daily()).toBe(1);
    const month = row(second).scheduled_date.slice(0, 7);
    expect(task()).toMatchObject({
      title: '1 session held without a share, no rate for a package of 7', status: 'todo', assignee_type: 'team', assignee_id: FINANCE_TEAM.id,
      link_type: 'therapist', link_id: IDS.therapist, auto_key: `no_share:${IDS.therapist}:${month}`,
    });
    expect(task().details).toContain(second);
    const before = fake.rows('sessions');
    expect(await daily()).toBe(0);
    expect(fake.rows('sessions')).toEqual(before); // nothing is paid or filled in
    expect(fake.rows('commission_history')).toHaveLength(1); // the one that was typed
    await rates({ commission_amounts: { individual: 400 }, doctor_commission_packages: { package_7_first_session: 4200, package_7_followup: 4200 } });
    await daily();
    expect(task()).toMatchObject({ status: 'done', completed_at: expect.any(String) });
  });

  it('a package with a plan', async () => {
    fake.table('packages').push({ id: id(1), psychologist_id: IDS.therapist, package_type: 'package_3', name: 'Three', session_count: 3, price: 3000, is_active: true });
    await rates({ commission_amounts: { individual: 400, package: 3000 }, doctor_commission_followup: 600 });
    const first = await sell('package_3', day(-3), { package_id: id(1), amount: 3000 });
    const second = await next(first, day(-2));
    await held(first, second);
    await daily();
    expect(task().title).toBe('2 sessions held without a share, no rate for a package of 3');
    expect(task().details).toContain(second);
  });

  it('a package whose first session was cancelled, and an old package session without any payment', async () => {
    const [first, second] = await sevens();
    row(first).status = 'cancelled';
    await daily();
    expect(task().details).toContain(second);
    fake.table('sessions').push({ ...row(second), id: id(51), client_id: id(52), package_group_id: null });
    await daily();
    // What was paid for the old one nobody knows: its payout waits, and is told of elsewhere (payoutsWithoutARate).
    expect(task().title).toMatch(/^1 session /);
    expect((await require('../services/shareMissingTasks').missing({ waiting: true })).map((s) => s.id).sort()).toEqual([second, id(51)].sort());
  });

  it('not: neither a rate nor Koott\'s part, that payout waits and is told of elsewhere (payoutsWithoutARate)', async () => {
    const s = await sell('individual', day(-2), { amount: 1000 });
    await held(s);
    await daily();
    expect(tasks()).toEqual([]);
    expect(await require('../services/shareMissingTasks').missing({ waiting: true })).toMatchObject([{ id: s, what: 'a single session' }]);
  });

  it('a couple session whose completion wrote all of it to Koott: also after the rate was added, until the share is set', async () => {
    await rates({ commission_amounts: { individual: 400 } });
    const s = await sell('couple', day(-2), { amount: 1500 });
    await held(s);
    // As completion wrote it before it asked the payout's own calculation.
    fake.table('commission_history').push({ id: id(2), session_id: s, psychologist_id: IDS.therapist, commission_amount: 1500, session_amount: 1500, payment_status: 'pending' });
    await daily();
    expect(task()).toMatchObject({ status: 'todo', title: '1 session held without a share, no rate for a couple session' });
    await rates({ commission_amounts: { individual: 400 }, doctor_commission_packages: { couple_session: 900 } });
    await daily();
    expect(task().status).toBe('todo'); // the row still says ₹0
    await type(s, 1500, 900);
    await daily();
    expect(task().status).toBe('done');
  });

  it('not: ₹0 that finance typed', async () => {
    const [, second] = await sevens();
    await daily();
    await type(second, 1000, 0);
    await daily();
    expect(task().status).toBe('done');
  });

  it('not: ₹0 that finance typed, also when ₹0 is what the page showed: it is saved, and nothing is due or paid', async () => {
    const [, second] = await sevens();
    const T2_SHEET = { id: id(61), psychologist_id: T2, is_active: true, effective_from: day(-90), commission_amounts: { individual: 1000 } };
    fake.table('doctor_commissions').push(T2_SHEET);
    const single = await sell('individual', day(-2), { amount: 1000, psychologist_id: T2, scheduled_time: '15:00' }); // all of it is Koott's part
    await held(single);
    await daily();
    expect(tasks().map((t) => t.status)).toEqual(['todo', 'todo']);
    const before = fake.rows('commission_history').length;
    await type(single, 1000, 0);
    expect(fake.rows('commission_history')).toHaveLength(before + 1);
    expect(fake.rows('commission_history').at(-1)).toMatchObject({ session_id: single, session_amount: 1000, commission_amount: 1000, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT' });
    expect(row(single)).toMatchObject({ price: 1000, therapist_commission: 0 });
    await daily();
    expect(tasks().map((t) => t.status).sort()).toEqual(['done', 'todo']);
    expect((await require('../services/clientErasure').nothingDue(IDS.client)).ids).toContain(single);
    expect(JSON.stringify(await require('../services/payouts').listPending({ psychologistId: T2, from: day(-30), to: day(0) }))).not.toMatch(/"(doctor_wallet|amount_due|total_doctor_wallet)":[1-9]/);
    expect(second).toBeTruthy();
  });

  it('not: a rate that is really ₹0', async () => {
    await rates({ commission_amounts: { individual: 400 }, doctor_commission_packages: { package_7_first_session: 0, package_7_followup: 0, couple_session: 0 } });
    const first = await sell('package_7', day(-3));
    const second = await next(first, day(-2));
    const couple = await sell('couple', day(-4), { amount: 400 });
    await held(first, second, couple);
    await calculateAndRecordCommission(couple);
    await daily();
    expect(tasks()).toEqual([]);
  });

  it('not: paid for with nothing, refunded, not paid, cancelled, still to be held, a free assessment, a no-show nobody paid for, a package that was refunded', async () => {
    const [first, second] = await sevens();
    const pay = (more) => fake.table('payments').push({ amount: 1000, ...more });
    pay({ id: id(11), status: 'refunded' }); pay({ id: id(12), status: 'pending' }); pay({ id: id(13), status: 'success', amount: 0 });
    const like = (n, more) => fake.table('sessions').push({ ...row(second), id: id(n), package_group_id: null, client_id: id(90 + n), ...more });
    like(21, { payment_id: id(11) }); like(22, { payment_id: id(12) }); like(23, { payment_id: id(13) }); like(24, { session_type: 'couple', session_count: 1 });
    like(25, { status: 'cancelled' }); like(26, { status: 'booked' }); like(27, { session_type: 'free_assessment' });
    like(28, { status: 'no_show', payment_id: id(12) });
    await daily();
    expect(task().title).toMatch(/^1 session /);
    row(second).status = 'no_show'; // the payout pages pay for one that was paid for
    await daily();
    expect(task()).toMatchObject({ status: 'todo', title: expect.stringMatching(/^1 session /) });
    fake.table('payments').find((p) => p.id === row(first).payment_id).status = 'refunded';
    await daily();
    expect(task().status).toBe('done');
  });

  it('not: from before the day this system opened, and none at all while that day is not set', async () => {
    const [, second] = await sevens();
    process.env.SHARE_TASKS_SINCE = day(-1);
    await daily();
    expect(tasks()).toEqual([]);
    delete process.env.SHARE_TASKS_SINCE;
    await daily();
    expect(tasks()).toEqual([]);
    process.env.SHARE_TASKS_SINCE = row(second).scheduled_date;
    await daily();
    expect(task().details).toContain(second);
  });
});

describe('the task', () => {
  it('one per therapist and month, by the day in India', async () => {
    const [, second] = await sevens();
    const like = (n, more) => fake.table('sessions').push({ ...row(second), id: id(n), ...more });
    process.env.SHARE_TASKS_SINCE = '2026-01-01';
    row(second).scheduled_date = '2026-01-31'; row(second).scheduled_time = '23:30:00';
    like(31, { scheduled_date: '2026-02-01', scheduled_time: '00:30:00' }); // still 31 January in UTC
    like(32, { scheduled_date: '2026-02-28' });
    like(33, { scheduled_date: '2026-02-28', psychologist_id: T2 });
    fake.table('doctor_commissions').push({ id: id(62), psychologist_id: T2, is_active: true, effective_from: '2026-01-01', commission_amounts: { package: 7000 } });
    expect(await daily()).toBe(3);
    expect(tasks().map((t) => [t.auto_key, parseInt(t.title, 10)]).sort()).toEqual([
      [`no_share:${IDS.therapist}:2026-01`, 1], [`no_share:${IDS.therapist}:2026-02`, 2], [`no_share:${T2}:2026-02`, 1]].sort());
  });

  it('changes its number, stays closed when Finance closed it, and opens again for another session', async () => {
    const [first, second] = await sevens();
    const month = row(second).scheduled_date;
    await daily();
    const made = task().id;
    const third = await next(first, day(-1));
    await held(third);
    row(third).scheduled_date = month;
    await daily();
    expect(task()).toMatchObject({ id: made, title: '2 sessions held without a share, no rate for a package of 7' });
    Object.assign(fake.table('tasks').find((t) => t.id === made), { status: 'done' });
    await daily();
    expect(task().status).toBe('done');
    await type(second, 1000, 600);
    const fourth = await next(first, day(-1));
    await held(fourth);
    row(fourth).scheduled_date = month;
    await daily();
    expect(task()).toMatchObject({ id: made, status: 'todo', completed_at: null, title: expect.stringMatching(/^2 sessions/) });
    expect(task().details).not.toContain(second);
  });

  it('a share typed while the job runs is not in it', async () => {
    const [, second] = await sevens();
    const money = require('../services/financeMoney');
    const load = money.loadSessionMoney;
    // The last of the first round's reads is the payments; the share is typed right after.
    const { supabaseAdmin } = require('../config/supabase');
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    let typed = false;
    const spy = jest.spyOn(supabaseAdmin, 'from').mockImplementation((table) => {
      if (table === 'payments' && !typed) {
        typed = true;
        fake.table('commission_history').push({ id: id(41), session_id: second, psychologist_id: IDS.therapist, session_amount: 1000, commission_amount: 400, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT' });
      }
      return from(table);
    });
    await daily();
    spy.mockRestore();
    expect([typed, money.loadSessionMoney === load]).toEqual([true, true]);
    expect(tasks()).toEqual([]);
  });

  it('a read that fails closes nothing, and the other rules go on', async () => {
    await sevens();
    expect((await runAutoTasks({ daily: true })).noShare).toBe(1);
    fake.failNext('doctor_commissions', 'select', { message: 'the database is away' });
    expect(await runAutoTasks({ daily: true })).toMatchObject({ noShare: 0, monthEnd: expect.any(Number) });
    expect(task().status).toBe('todo');
  });

  it('two runs at once make one task', async () => {
    await sevens();
    const made = await Promise.all([daily(), daily()]);
    expect(made.sort()).toEqual([0, 1]);
    expect(task().status).toBe('todo');
  });
});
