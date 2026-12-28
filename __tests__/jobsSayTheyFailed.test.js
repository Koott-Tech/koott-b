/**
 * Story 7.3 (known since 5.9): a job whose database reads or writes fail says so, to `--run` and in the
 * worker's record, and one bad row does not stop the others. Through the real runner; made-up people.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockSend = jest.fn(async () => ({ success: true }));
jest.mock('../utils/whatsapp', () => ({ sendSessionReminder: (...a) => mockSend(...a) }));
const mockMail = jest.fn(async () => ({ success: true }));
jest.mock('../utils/emailService', () => ({ sendCustomEmail: (...a) => mockMail(...a), sendEmail: (...a) => mockMail(...a) }));
const mockSync = jest.fn();
jest.mock('../utils/googleCalendarService', () => ({ syncCalendarEvents: (...a) => mockSync(...a) }));
jest.mock('../services/sessionMeetRepairService', () => ({ regenerateSessionMeet: jest.fn(async () => ({ success: false })) }));
jest.mock('../utils/observability', () => ({ ...jest.requireActual('../utils/observability'), captureException: jest.fn() }));
process.env.LIVE_JOBS = 'on';
process.env.AUTO_TASKS = 'on';
process.env.OVERBOOKING_ALERT_EMAIL = 'ops@e2e.test';
process.env.CRAWLER_ALERT_RECIPIENTS = 'ops@e2e.test';

const fake = require('./support/fakeSupabase.cjs');
const { createRunner } = require('../jobs/runner');
const { byName } = require('../jobs/registry');
const { addDaysYmd, todayIst, istParts } = require('../utils/istDate');

['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
const runner = createRunner({ log: { info() {}, warn() {}, error() {} } });
const run = async (name) => { const { status, result } = await runner.run(byName(name)); return [status, result?.reason]; };
const DOWN = { code: '08006', message: 'no connection' };
const id = (n) => `0e2e0000-0000-4000-8000-0000000074${String(n).padStart(2, '0')}`;
const TEAMS = [{ id: id(90), name: 'Operations' }, { id: id(91), name: 'Finance' }, { id: id(92), name: 'Marketing' }, { id: id(93), name: 'HR' }];

beforeEach(() => { fake.reset({}); jest.clearAllMocks(); require('../utils/people').forgetTeams?.(); });

describe('session-reminders', () => {
  const inAnHour = istParts(new Date(Date.now() + 60 * 60000));
  const seed = () => fake.reset({
    clients: [1, 2].map((n) => ({ id: id(n), user_id: n === 1 ? id(70) : null, first_name: 'Meera', last_name: 'Test', phone_number: '+910000000000', reminder_whatsapp: true })),
    psychologists: [{ id: id(5), first_name: 'Anil', last_name: 'Test' }],
    sessions: [1, 2].map((n) => ({
      id: id(10 + n), client_id: id(n), psychologist_id: id(5), status: 'booked', session_type: 'individual', reminder_sent: false,
      scheduled_date: inAnHour.dateStr, scheduled_time: `${String(inAnHour.hour).padStart(2, '0')}:${String(inAnHour.minute).padStart(2, '0')}:00`,
    })),
  });
  const marks = () => fake.rows('sessions').map((s) => s.reminder_sent);

  it('works: both are reminded once', async () => {
    seed();
    expect(await run('session-reminders')).toEqual(['ok', undefined]);
    expect([mockSend.mock.calls.length, marks()]).toEqual([2, [true, true]]);
    // The notice hangs on the client's login; one without a login gets none (real Postgres: whatsappProof.js).
    expect(fake.rows('notifications').map((n) => [n.user_id, n.related_id])).toEqual([[id(70), id(11)]]);
  });

  it('the sessions cannot be read: failed', async () => {
    seed();
    fake.failNext('sessions', 'select', DOWN);
    expect(await run('session-reminders')).toEqual(['failed', 'the sessions could not be read']);
  });

  it('one session cannot be marked: failed, the other client is reminded, and the next run reminds the first', async () => {
    seed();
    fake.failNext('sessions', 'update', DOWN);
    expect(await run('session-reminders')).toEqual(['failed', '1 of 2 reminders could not be handled']);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await run('session-reminders')).toEqual(['ok', undefined]);
    expect([mockSend.mock.calls.length, marks()]).toEqual([2, [true, true]]);
  });

  it('a fault before anything was sent does not leave a client marked as reminded', async () => {
    seed();
    fake.table('sessions').pop();
    let reads = 0;
    const { supabaseAdmin } = require('../config/supabase');
    const own = supabaseAdmin.from.bind(supabaseAdmin);
    const spy = jest.spyOn(supabaseAdmin, 'from').mockImplementation((table) => {
      if (table === 'sessions') { reads += 1; if (reads === 3) throw new Error('lost'); }
      return own(table);
    });
    expect((await run('session-reminders'))[0]).toBe('failed');
    spy.mockRestore();
    expect([mockSend.mock.calls.length, marks()]).toEqual([0, [false]]);
  });

  it('a refused one that cannot be given back is tried again, and said when it stays', async () => {
    seed();
    fake.table('sessions').pop();
    mockSend.mockImplementationOnce(async () => { fake.failNext('sessions', 'update', DOWN); return { success: false }; });
    expect(await run('session-reminders')).toEqual(['ok', undefined]);
    expect(marks()).toEqual([false]);
    mockSend.mockImplementationOnce(async () => { fake.failNext('sessions', 'update', DOWN); fake.failNext('sessions', 'update', DOWN); return { success: false }; });
    expect((await run('session-reminders'))[0]).toBe('failed');
  });
});

describe('auto-tasks', () => {
  // A day in the middle of a month, at noon: on the 1st there is one task more (the payouts), and before nine no daily one.
  const only = { doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout'] };
  beforeAll(() => jest.useFakeTimers({ now: new Date('2026-12-15T06:30:00Z'), ...only }));
  afterAll(() => jest.useRealTimers());
  const lead = (n) => ({ id: id(n), name: `Lead ${n}`, source: 'website', stage: 'new', contacted_at: null, created_at: '2026-12-15T03:30:00Z' });
  const seed = (more) => fake.reset({ teams: TEAMS, leads: [lead(1), lead(2)], ...more });
  const keys = () => fake.rows('tasks').map((t) => t.auto_key).sort();

  it('works', async () => {
    seed();
    expect(await run('auto-tasks')).toEqual(['ok', undefined]);
    expect(keys()).toEqual([`lead_call:${id(1)}`, `lead_call:${id(2)}`]);
  });

  it('the teams cannot be read: failed', async () => {
    seed();
    for (let i = 0; i < 3; i += 1) fake.failNext('teams', 'select', DOWN);
    expect(await run('auto-tasks')).toEqual(['failed', 'the teams could not be read']);
  });

  it('one rule cannot read: failed, the other rules did their work', async () => {
    seed();
    fake.failNext('client_packages', 'select', DOWN);
    expect(await run('auto-tasks')).toEqual(['failed', '1 read(s) or write(s) failed']);
    expect(keys()).toHaveLength(2);
  });

  it('one task cannot be written: failed, the next one is, and the next run writes the first', async () => {
    seed();
    fake.failNext('tasks', 'upsert', DOWN);
    expect((await run('auto-tasks'))[0]).toBe('failed');
    expect(keys()).toHaveLength(1);
    expect((await run('auto-tasks'))[0]).toBe('ok');
    expect(keys()).toHaveLength(2);
  });

  it('a refund request that cannot be saved: failed, and the next run saves it', async () => {
    const now = new Date().toISOString();
    seed({
      leads: [],
      sessions: [{ id: id(20), client_id: id(1), psychologist_id: id(5), status: 'canceled', updated_at: now, scheduled_date: addDaysYmd(todayIst(), -1), scheduled_time: '10:00:00', price: 1500, payment_id: id(21) }],
      payments: [{ id: id(21), client_id: id(1), amount: 1500, status: 'success', razorpay_payment_id: 'pay_x', created_at: now }],
    });
    fake.failNext('refund_requests', 'insert', DOWN);
    expect((await run('auto-tasks'))[0]).toBe('failed');
    expect(fake.rows('refund_requests')).toHaveLength(0);
    expect((await run('auto-tasks'))[0]).toBe('ok');
    expect(fake.rows('refund_requests')).toEqual([expect.objectContaining({ session_id: id(20), payment_id: id(21) })]);
  });

  it('it cannot be read which clients are deleted: no task to call one, failed, and the next run knows', async () => {
    seed({
      leads: [], clients: [{ id: id(1), erased_at: '2026-12-20T00:00:00Z' }, { id: id(2), erased_at: null }],
      sessions: [1, 2].map((n) => ({ id: id(20 + n), client_id: id(n), psychologist_id: id(5), status: 'cancelled', updated_at: new Date().toISOString(), scheduled_date: addDaysYmd(todayIst(), 3), scheduled_time: '10:00:00' })),
    });
    fake.failNext('clients', 'select', DOWN);
    expect((await run('auto-tasks'))[0]).toBe('failed');
    expect(keys().filter((k) => k.includes(id(21)))).toEqual([]);
    expect((await run('auto-tasks'))[0]).toBe('ok');
    expect([id(21), id(22)].map((s) => keys().filter((k) => k.includes(s)).length > 0)).toEqual([false, true]);
  });

  it('whether a client paid later is not known: no call about an unpaid booking, and failed', async () => {
    const pay = (n, status, minutes) => ({ id: id(n), client_id: id(1), amount: 1500, status, razorpay_order_id: 'order_x', created_at: new Date(Date.now() - minutes * 60000).toISOString() });
    seed({ leads: [], payments: [pay(30, 'failed', 60), pay(31, 'success', 30)] });
    const { supabaseAdmin } = require('../config/supabase');
    const own = supabaseAdmin.from.bind(supabaseAdmin);
    let reads = 0;
    const spy = jest.spyOn(supabaseAdmin, 'from').mockImplementation((table) => {
      if (table === 'payments') { reads += 1; if (reads === 2) fake.failNext('payments', 'select', DOWN); }
      return own(table);
    });
    expect((await run('auto-tasks'))[0]).toBe('failed');
    spy.mockRestore();
    expect(keys()).toEqual([]);
  });

  it('a daily rule that failed is tried again by the next run, not tomorrow', async () => {
    jest.setSystemTime(new Date('2026-12-16T06:30:00Z'));
    try {
      seed({ leads: [], blogs: [{ id: id(40), title: 'Post', status: 'published', updated_at: '2026-01-01T00:00:00Z' }] });
      fake.failNext('blogs', 'select', DOWN);
      expect((await run('auto-tasks'))[0]).toBe('failed');
      expect(keys()).toEqual([]);
      expect((await run('auto-tasks'))[0]).toBe('ok');
      expect(keys()).toHaveLength(1);
      fake.table('tasks').length = 0;
      await run('auto-tasks'); // done for today
      expect(keys()).toEqual([]);
    } finally { jest.setSystemTime(new Date('2026-12-15T06:30:00Z')); }
  });
});

describe('calendar-sync', () => {
  const day = addDaysYmd(todayIst(), 2);
  const event = { title: 'Busy', start: new Date(`${day}T10:00:00+05:30`), end: new Date(`${day}T11:00:00+05:30`), status: 'confirmed' };
  const seed = () => {
    require('../services/calendarSyncService').lastSyncTimes.clear();
    fake.reset({
      psychologists: [1, 2].map((n) => ({ id: id(n), first_name: 'T', last_name: String(n), google_calendar_credentials: { access_token: 'x', syncToken: 'old' } })),
      availability: [1, 2].map((n) => ({ id: id(50 + n), psychologist_id: id(n), date: day, time_slots: ['09:00', '10:00'], is_available: true, updated_at: '2026-12-01T00:00:00Z' })),
    });
    mockSync.mockImplementation(async () => ({ success: true, externalEvents: [event], syncedAt: new Date(), nextSyncToken: 'new' }));
  };
  const tokens = () => fake.rows('psychologists').map((p) => p.google_calendar_credentials.syncToken);
  const slots = () => fake.rows('availability').map((a) => a.time_slots.join());

  it('works: the taken hour closes and Google\'s place is kept', async () => {
    seed();
    expect(await run('calendar-sync')).toEqual(['ok', undefined]);
    expect([slots(), tokens()]).toEqual([['09:00', '09:00'], ['new', 'new']]);
  });

  it('the therapists cannot be read: failed', async () => {
    seed();
    fake.failNext('psychologists', 'select', DOWN);
    expect(await run('calendar-sync')).toEqual(['failed', 'the therapists could not be read']);
  });

  it('one day cannot be read: failed, the other therapist is done, and Google is asked again from the old place', async () => {
    seed();
    fake.failNext('availability', 'select', DOWN);
    expect(await run('calendar-sync')).toEqual(['failed', '1 of 2 calendars could not be taken over']);
    expect([slots().sort(), tokens().sort()]).toEqual([['09:00', '09:00,10:00'], ['new', 'old']]);
    require('../services/calendarSyncService').lastSyncTimes.clear();
    expect((await run('calendar-sync'))[0]).toBe('ok');
    expect([slots(), tokens()]).toEqual([['09:00', '09:00'], ['new', 'new']]);
  });

  it('Google gives no answer: failed. A therapist who has to connect again: not the job\'s failure', async () => {
    seed();
    mockSync.mockImplementationOnce(async () => ({ success: false, error: 'socket hang up', externalEvents: [] }));
    expect((await run('calendar-sync'))[0]).toBe('failed');
    seed();
    mockSync.mockImplementationOnce(async () => ({ success: false, error: 'invalid_grant', needsPerson: true, externalEvents: [] }));
    expect((await run('calendar-sync'))[0]).toBe('ok');
  });
});

describe('daily-availability', () => {
  const day = addDaysYmd(todayIst(), 21);
  const seed = () => fake.reset({ psychologists: [1, 2].map((n) => ({ id: id(n), designation: 'therapist' })), availability: [] });
  const days = () => fake.rows('availability').filter((a) => a.date === day).length;

  it('works', async () => {
    seed();
    expect(await run('daily-availability')).toEqual(['ok', undefined]);
    expect(days()).toBe(2);
  });

  it('the therapists cannot be read: failed', async () => {
    seed();
    for (let i = 0; i < 3; i += 1) fake.failNext('psychologists', 'select', DOWN);
    expect((await run('daily-availability'))[0]).toBe('failed');
  });

  it('one therapist does not get the day: failed, the other one does', async () => {
    seed();
    fake.failNext('availability', 'insert', DOWN); // all at once
    fake.failNext('availability', 'insert', DOWN); // the first on its own
    const [status, reason] = await run('daily-availability');
    expect([status, days()]).toEqual(['failed', 1]);
    expect(reason).toMatch(/^a day of 1 therapists was not added.*--run daily-availability/);
    expect(await run('daily-availability')).toEqual(['ok', undefined]); // run again by hand
    expect(days()).toBe(2);
  });

  describe('nights that were missed', () => {
    const on = (n) => jest.setSystemTime(new Date(`${addDaysYmd(START, n)}T00:00:05+05:30`));
    const START = addDaysYmd(todayIst(), 1);
    const at = (n) => addDaysYmd(START, 21 + n);
    const has = (n) => fake.rows('availability').filter((a) => a.psychologist_id === id(n)).map((a) => a.date).sort();
    const remove = (n, date) => { const t = fake.table('availability'); t.splice(t.findIndex((a) => a.psychologist_id === id(n) && a.date === date), 1); };
    const works = async () => expect(await run('daily-availability')).toEqual(['ok', undefined]);
    beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout'] }); on(0); seed(); });
    afterEach(() => jest.useRealTimers());

    it('no worker for two nights: the next run adds those days too', async () => {
      await works();
      on(3); await works();
      expect([has(1), has(2)]).toEqual(Array(2).fill([at(0), at(1), at(2), at(3)]));
    });

    it('a night that failed: the next one adds its day for the therapist who missed it', async () => {
      await works();
      on(1);
      fake.failNext('availability', 'insert', DOWN); fake.failNext('availability', 'insert', DOWN);
      expect((await run('daily-availability'))[0]).toBe('failed');
      on(2); await works();
      expect([has(1), has(2)]).toEqual(Array(2).fill([at(0), at(1), at(2)]));
    });

    it('away for longer than the window: from today on', async () => {
      await works();
      on(40); await works();
      expect([has(1)[1], has(1).length]).toEqual([addDaysYmd(START, 40), 23]);
    });

    it('a day that a person deleted stays closed: on the same day, the next night, and after a failed one', async () => {
      await works();
      remove(1, at(0));
      await works(); // the worker starts again
      on(1);
      fake.failNext('availability', 'insert', DOWN); fake.failNext('availability', 'insert', DOWN); fake.failNext('availability', 'insert', { ...DOWN });
      fake.table('availability').push({ id: id(80), psychologist_id: id(1), date: at(1), time_slots: ['10:00'], is_available: true });
      fake.table('slot_events').push({ id: id(81), psychologist_id: id(1), slot_date: at(1), slot_time: '10:00:00', event: 'created', actor: 'therapist' });
      expect((await run('daily-availability'))[0]).toBe('failed'); // therapist 2 has no day
      remove(1, at(1));
      on(2); await works();
      expect([has(1), has(2)]).toEqual([[at(2)], [at(0), at(1), at(2)]]);
    });

    it('a day that a new therapist deleted from their first three weeks stays closed', async () => {
      await works();
      fake.table('psychologists').push({ id: id(3), designation: 'therapist', created_at: new Date().toISOString() });
      on(2); // no worker on the night before; they had days up to at(0), and deleted that one
      fake.table('app_settings')[0].value = { through: at(-1) };
      await works();
      expect(has(3)).toEqual([at(1), at(2)]);
    });

    it('without a record of its own only the new day is added', async () => {
      await works();
      expect(has(1)).toEqual([at(0)]);
    });

    it.each([['app_settings', 'select'], ['app_settings', 'upsert'], ['slot_events', 'select']])('%s fails (%s): failed, and the next run puts it right', async (table, op) => {
      for (let i = 0; i < 3; i += 1) fake.failNext(table, op, DOWN);
      expect((await run('daily-availability'))[0]).toBe('failed');
      seed(); await works();
      expect([days(), fake.rows('app_settings').map((r) => r.value)]).toEqual([0, [{ through: at(0) }]]);
      expect(has(2)).toEqual([at(0)]);
    });
  });
});

describe('a failure is told', () => {
  const { captureException } = require('../utils/observability');
  it.each([['daily-availability', 1], ['overbooking-crawler', 1], ['missing-links-crawler', 1], ['session-reminders', 2]])('%s: after %i, and one that runs once a day every time', async (name, after) => {
    captureException.mockClear();
    const own = createRunner({ log: { info() {}, warn() {}, error() {} } });
    const job = { ...byName(name), handler: async () => ({ success: false, reason: 'made up' }) };
    const told = [];
    for (let i = 0; i < 3; i += 1) { await own.run(job); told.push(captureException.mock.calls.length); }
    expect(told).toEqual(after === 1 ? [1, 2, 3] : [0, 1, 1]);
    expect(captureException.mock.calls[0][0].message).toBe(`Job ${name} ${after === 1 ? 'failed' : 'keeps failing'}: made up`);
  });

  it('daily-availability also runs when the worker starts', () => {
    expect(byName('daily-availability').atStart).toBe(true);
  });
});

describe('the two nightly checks', () => {
  const today = todayIst();
  const twice = () => fake.reset({
    psychologists: [{ id: id(5), first_name: 'A', last_name: 'B' }], clients: [], packages: [],
    sessions: [1, 2].map((n) => ({ id: id(n), psychologist_id: id(5), client_id: id(60 + n), scheduled_date: today, scheduled_time: '23:00:00', status: 'booked', session_type: 'individual', notified_at: null })),
  });

  it.each(['overbooking-crawler', 'missing-links-crawler'])('%s: works; failed when it cannot look, or its email does not go', async (name) => {
    twice();
    expect(await run(name)).toEqual(['ok', undefined]);
    expect(mockMail).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i += 1) fake.failNext('sessions', 'select', DOWN);
    expect((await run(name))[0]).toBe('failed');
    twice();
    mockMail.mockRejectedValueOnce(new Error('mail server away'));
    expect((await run(name))[0]).toBe('failed');
  });
});
