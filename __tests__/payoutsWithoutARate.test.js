/**
 * Story 5.8, decided on 26 December: Finance and Admin are told that payouts wait for a rate. One notice
 * per therapist, at most one a day, never twice. Two programs at once on a real Postgres:
 * deploy/local-aws/dailyToolsProof.js. Made-up people; the emails stop at a stand-in.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/emailService', () => ({ sendEmail: jest.fn(async () => ({ accepted: ['x'], rejected: [] })) }));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const fake = require('./support/fakeSupabase.cjs');
const { clockAt, quiet } = require('./support/financeCalls.cjs');
const { sendEmail } = require('../utils/emailService');
const { tellFinance } = require('../services/payoutsWithoutARate');

const id = (n) => `0e2e0000-0000-4000-8000-00000000b${String(n).padStart(3, '0')}`;
const TEAM = { id: id(1), name: 'Finance' };
const [ASHA, BINA] = [id(11), id(12)];
const user = (n, role, more) => ({ id: id(n), email: `${role}${n}@example.test`, role, is_active: true, ...more });
const session = (n, psychologist_id, more) => ({ id: id(100 + n), psychologist_id, client_id: id(90), session_type: 'Individual Session', status: 'completed', price: 1234, session_count: 1, scheduled_date: '2026-12-10', created_at: '2026-12-01T00:00:00Z', ...more });
const seed = (tables) => fake.reset({
  users: [user(21, 'finance'), user(22, 'admin'), user(23, 'superadmin'), user(24, 'operations'), user(25, 'finance', { is_active: false }), user(26, 'client')],
  psychologists: [{ id: ASHA, first_name: 'Asha', last_name: 'Menon', email: 'asha@example.test', is_active: true }, { id: BINA, first_name: 'Bina', last_name: 'Das', email: 'bina@example.test', is_active: true }],
  clients: [{ id: id(90), first_name: 'Secret', last_name: 'Client', created_at: '2026-01-05T00:00:00Z' }],
  // The team Finance has one person of its own, with another role.
  teams: [TEAM], team_members: [{ team_id: TEAM.id, person_type: 'user', person_id: id(24) }, { team_id: TEAM.id, person_type: 'user', person_id: id(21) }],
  tasks: [], task_notifications: [], doctor_commissions: [], commission_history: [], packages: [], payments: [],
  sessions: [session(1, ASHA), session(2, ASHA, { session_type: 'couple' }), session(3, BINA)], ...tables,
});
const DAY1 = '2026-12-20T10:00:00+05:30';
const TOLD = ['admin22', 'finance21', 'operations24', 'superadmin23'];
const mails = () => sendEmail.mock.calls.map(([m]) => m);
const whom = () => mails().map((m) => m.to.split('@')[0]).sort();
const task = (t) => fake.rows('tasks').find((x) => x.auto_key === `no_rate:${t}`);
const run = async (at) => { if (at) clockAt(at); sendEmail.mockClear(); return tellFinance(); };
const rate = (t, more) => fake.table('doctor_commissions').push({ id: id(200 + fake.rows('doctor_commissions').length), psychologist_id: t, is_active: true, effective_from: '2026-12-20', commission_amounts: { individual: 400 }, ...more });

beforeAll(quiet);
beforeEach(() => { process.env.SHARE_TASKS_SINCE = '2026-12-01'; process.env.TASK_EMAILS = 'on'; seed(); clockAt(DAY1); });
afterAll(() => { delete process.env.SHARE_TASKS_SINCE; delete process.env.TASK_EMAILS; jest.useRealTimers(); jest.restoreAllMocks(); });

test('one notice per therapist, to Finance and Admin, in the app and by email; no client and no amount in it', async () => {
  expect(await run()).toMatchObject({ success: true, therapists: 2, waiting: 3 });
  expect(fake.rows('tasks')).toHaveLength(2);
  expect(task(ASHA)).toMatchObject({ title: 'Asha Menon: 2 payouts wait, no rate entered', status: 'todo', priority: 'high', assignee_type: 'team', assignee_id: TEAM.id, link_type: 'therapist', link_id: ASHA });
  expect(task(ASHA).details).toContain("entered for a couple session, a single session.");
  expect(task(BINA).title).toBe('Bina Das: 1 payout waits, no rate entered');
  expect(whom()).toEqual([...TOLD, ...TOLD].sort());
  expect(fake.rows('task_notifications')).toHaveLength(8);
  expect(JSON.stringify([fake.rows('tasks'), fake.rows('task_notifications'), mails()])).not.toMatch(/Secret|1234|1,234|₹\s?[1-9]/);
  expect(mails().find((m) => m.to.startsWith('admin') && /Asha/.test(m.subject))).toMatchObject({ subject: 'Koott task: Asha Menon: 2 payouts wait, no rate entered', html: expect.stringContaining('Payouts wait because no rate is entered. Please enter it.') });
});

test('the price of a package is not known: the task says so, alone and beside the other reason', async () => {
  rate(BINA, { commission_amounts: { package_3: 900 } });
  const follow = { session_type: 'Package Session', session_count: 3, package_session_number: 2, price: 0 };
  seed({ doctor_commissions: fake.rows('doctor_commissions'), sessions: [session(1, BINA, follow)] });
  await run();
  expect(task(BINA)).toMatchObject({
    title: 'Bina Das: 1 payout waits, price of the package not known',
    details: "For a package of 3 only Koott's part is entered, and it is not known what was paid for the package. So nobody knows what to pay: these sessions are not in the sum that is due, and Mark as paid leaves them out.\nEnter the therapist's rate for the package in Therapist Earnings, or type the therapist's amount on each session. The payouts then go on by themselves and this task closes.",
  });
  expect(mails()).toHaveLength(4);
  expect(mails().some((m) => m.html.includes('Payouts wait because something is not entered. The task says what.'))).toBe(true);
  fake.table('sessions').push(session(2, BINA));
  await run('2026-12-21T10:00:00+05:30');
  expect(task(BINA).title).toBe('Bina Das: 2 payouts wait, no rate entered or price of the package not known');
  expect(task(BINA).details).toMatch(/^Neither the therapist's rate nor Koott's part is entered for a single session\.[^]*\nFor a package of 3 only Koott's part is entered/);
  expect(mails().some((m) => m.html.includes('Payouts still wait because something is not entered. The task says what.'))).toBe(true);
  // The therapist's rate for the package does away with one of the two.
  Object.assign(fake.table('doctor_commissions')[0], { doctor_commission_packages: { package_3_followup: 2100 } });
  await run('2026-12-22T10:00:00+05:30');
  expect(task(BINA).title).toBe('Bina Das: 1 payout waits, no rate entered');
});

test('the same day: nothing more, also when another one waits; the task says how many', async () => {
  await run();
  fake.table('sessions').push(session(4, BINA));
  await run('2026-12-20T20:00:00+05:30');
  expect(mails()).toEqual([]);
  expect(task(BINA).title).toBe('Bina Das: 2 payouts wait, no rate entered');
});

test('the next days: one reminder a day, by the day in India', async () => {
  await run('2026-12-20T23:50:00+05:30');
  await run('2026-12-21T00:20:00+05:30'); // still the 20th in UTC
  expect(whom()).toEqual([...TOLD, ...TOLD].sort());
  expect(mails()[0].html).toContain('Payouts still wait because no rate is entered. Please enter it.');
  await run('2026-12-21T20:00:00+05:30');
  expect(mails()).toEqual([]);
  await run('2026-12-22T09:40:00+05:30');
  expect(mails()).toHaveLength(8);
});

test('two at once, on the first day and on the next: nobody hears twice', async () => {
  for (const at of [DAY1, '2026-12-21T10:00:00+05:30']) {
    clockAt(at); sendEmail.mockClear();
    await Promise.all([tellFinance(), tellFinance()]);
    expect([at, whom()]).toEqual([at, [...TOLD, ...TOLD].sort()]);
  }
  expect(fake.rows('tasks')).toHaveLength(2);
});

test('stopped after the task was made and before anybody was told: the next run tells them, once', async () => {
  // Asha's: once in createTask(), which only logs it, and once here.
  for (let i = 0; i < 2; i += 1) fake.failNext('task_notifications', 'upsert', { code: 'XX000', message: 'stopped' });
  expect(await run()).toMatchObject({ success: false, reason: '1 therapist(s) could not be told of' });
  expect(fake.rows('tasks')).toHaveLength(2);
  await run();
  const each = fake.rows('task_notifications').map((n) => `${n.task_id} ${n.recipient_id}`);
  expect([each.length, new Set(each).size]).toEqual([8, 8]);
});

test('the rate is entered: the task closes by itself and nobody is reminded; when one waits again it opens', async () => {
  await run();
  rate(BINA);
  await run('2026-12-21T10:00:00+05:30');
  expect(task(BINA)).toMatchObject({ status: 'done', title: 'No payout waits any more', completed_at: expect.any(String) });
  expect(mails().some((m) => /Bina|any more/.test(m.subject))).toBe(false);
  fake.table('sessions').push(session(5, BINA, { session_type: 'Package Session', session_count: 3 }));
  await run('2026-12-22T10:00:00+05:30');
  expect(task(BINA)).toMatchObject({ status: 'todo', completed_at: null, title: 'Bina Das: 1 payout waits, no rate entered' });
  expect(mails().filter((m) => /Bina/.test(m.subject))).toHaveLength(4);
});

test('closed by hand while something waits: quiet that day, open again the next', async () => {
  await run();
  Object.assign(fake.table('tasks').find((t) => t.auto_key === `no_rate:${ASHA}`), { status: 'done', updated_at: '2026-12-20T05:00:00Z' });
  await run('2026-12-20T18:00:00+05:30');
  expect(task(ASHA).status).toBe('done');
  await run('2026-12-21T10:00:00+05:30');
  expect(task(ASHA).status).toBe('todo');
  expect(mails().filter((m) => /Asha/.test(m.subject))).toHaveLength(4);
});

test('not counted: still to come, cancelled, paid, typed by hand, a free assessment, older than the month before this system opened', async () => {
  const typed = { session_amount: 1000, commission_amount: 1000, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT', psychologist_id: ASHA };
  seed({
    sessions: [session(1, ASHA, { status: 'booked' }), session(2, ASHA, { status: 'cancelled' }), session(3, ASHA), session(4, ASHA), session(5, ASHA, { session_type: 'free_assessment' }), session(6, ASHA, { scheduled_date: '2026-10-31' }), session(7, ASHA, { therapist_commission: 500 })],
    commission_history: [{ ...typed, id: id(301), session_id: id(103) }, { ...typed, id: id(302), session_id: id(104), notes: null, commission_amount: 0, payment_status: 'paid' }],
  });
  expect(await run()).toEqual({ idle: true });
  expect(fake.rows('tasks')).toEqual([]);
});

test('a read that fails says so and closes nothing', async () => {
  await run();
  fake.failNext('doctor_commissions', 'select', { message: 'the database is away' });
  await expect(run('2026-12-21T10:00:00+05:30')).rejects.toBeTruthy();
  expect(fake.rows('tasks').map((t) => t.status)).toEqual(['todo', 'todo']);
});

test('held in the month before this system opened: told too, and by that day alone; without the day every one is', async () => {
  const old = { sessions: [session(1, ASHA, { scheduled_date: '2026-11-01' }), session(2, ASHA, { scheduled_date: '2026-10-31' })] };
  seed(old);
  process.env.SHARE_TASKS_SINCE = '2026-12-31';
  expect(await run()).toMatchObject({ waiting: 1 });
  expect(task(ASHA).title).toBe('Asha Menon: 1 payout waits, no rate entered');
  seed({ sessions: [session(1, ASHA, { scheduled_date: '2026-12-01' }), session(2, ASHA, { scheduled_date: '2026-11-30' })] });
  process.env.SHARE_TASKS_SINCE = '2027-01-01';
  expect(await run()).toMatchObject({ waiting: 1 });
  seed(old); delete process.env.SHARE_TASKS_SINCE;
  expect(await run()).toMatchObject({ waiting: 2 });
});

test('without TASK_EMAILS only the notice in the app', async () => {
  process.env.TASK_EMAILS = 'off';
  await run();
  expect([fake.rows('task_notifications').length, mails().length]).toEqual([8, 0]);
});

test('the job: every hour of the day, live, behind AUTO_TASKS and the switch door of the jobs', () => {
  const { byName } = require('../jobs/registry');
  expect(byName('payouts-without-a-rate')).toMatchObject({ live: true, switch: 'AUTO_TASKS', schedule: '40 9-20 * * *' });
});
