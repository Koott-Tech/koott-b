/**
 * Story 13.4c, requirement 8 (R4; CH-18): database calls inside loops are batched. For each
 * changed loop: the same rows are read and written as before, with fewer queries. The rows
 * part passed on the code before the change; the query counts were added with it.
 *
 * The in-memory Supabase (support/fakeSupabase.cjs) records every query in `log`. Mock data.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const fake = require('./support/fakeSupabase.cjs');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const strip = (rows, drop = ['id', 'created_at', 'updated_at', 'occurred_at']) =>
  rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !drop.includes(k))));
const byKey = (k) => (a, b) => (String(a[k]) < String(b[k]) ? -1 : String(a[k]) > String(b[k]) ? 1 : 0);
const count = (table, op) => fake.log.filter((q) => q.table === table && (!op || q.op === op)).length;

beforeEach(() => fake.reset({}));

// ── utils/defaultAvailabilityService.js addNextDayAvailability (CH-18) ───────────────────────
describe('addNextDayAvailability (nightly: the date three weeks ahead for every therapist)', () => {
  const { addNextDayAvailability } = require('../utils/defaultAvailabilityService');
  const { slotsForDate } = require('../utils/workingHours');
  const { filterSlotsByRecurringBlocks } = require('../utils/recurringBlocksHelper');

  // The IST date three weeks ahead (story 12.3: the job reads India's day in any zone).
  const target = () => require('../utils/istDate').addDaysYmd(require('../utils/istDate').todayIst(), 21);

  function seed(n) {
    const date = target();
    const dow = new Date(`${date}T12:00:00`).getDay();
    const psychologists = [];
    for (let i = 1; i <= n; i += 1) psychologists.push({ id: id(i), designation: i % 4 === 0 ? 'psychiatrist' : 'therapist', working_hours: null });
    fake.reset({
      psychologists,
      // Therapist 1 already has the day; 2 blocks the whole weekday; 3 blocks two hours on the date.
      availability: [{ id: id(900), psychologist_id: id(1), date, time_slots: ['10:00'], is_available: true }],
      psychologist_recurring_blocks: [{ id: id(800), psychologist_id: id(2), day_of_week: dow, block_entire_day: true, time_slots: null }],
      psychologist_date_blocks: [{ id: id(801), psychologist_id: id(3), date, block_entire_day: false, time_slots: ['10:00', '11:00'] }],
    });
    return { date, dow, psychologists };
  }

  function expectedRows({ date, dow, psychologists }) {
    const blocks = {
      [id(2)]: [{ psychologist_id: id(2), day_of_week: dow, block_entire_day: true, time_slots: null }],
      [id(3)]: [{ psychologist_id: id(3), date, block_entire_day: false, time_slots: ['10:00', '11:00'] }],
    };
    return psychologists.filter((p) => p.id !== id(1)).map((p) => ({
      psychologist_id: p.id,
      date,
      time_slots: filterSlotsByRecurringBlocks([...slotsForDate(p, date)], date, blocks[p.id] || []),
      is_available: true,
    }));
  }

  test('writes the same availability and slot-event rows; skips the therapist who has the day', async () => {
    const world = seed(5);
    const result = await addNextDayAvailability();
    expect(result).toEqual({ success: true, message: 'Updated 4 psychologists, 1 already had availability', updated: 4, skipped: 1 });

    const written = strip(fake.rows('availability').filter((r) => r.id !== id(900))).sort(byKey('psychologist_id'));
    expect(written).toEqual(expectedRows(world));
    expect(written.find((r) => r.psychologist_id === id(2)).time_slots).toEqual([]);
    expect(written.find((r) => r.psychologist_id === id(3)).time_slots).not.toContain('10:00');
    // The untouched row is still as it was.
    expect(fake.rows('availability').find((r) => r.id === id(900)).time_slots).toEqual(['10:00']);
    // One opened-slot event per opened hour, as before.
    const events = fake.rows('slot_events');
    const opened = expectedRows(world).reduce((n, r) => n + r.time_slots.length, 0);
    expect(events).toHaveLength(opened);
    expect(new Set(events.map((e) => e.psychologist_id))).toEqual(new Set([id(3), id(4), id(5)]));
  });

  test('with fewer queries: one existence read, one read per block table, one insert', async () => {
    seed(12);
    await addNextDayAvailability();
    // The job's table probe, then one read for all twelve (was the probe + one per therapist: 13).
    expect(count('availability', 'select')).toBe(2);
    expect(fake.log.filter((q) => q.table === 'availability' && q.filters.some((f) => f.kind === 'in'))).toHaveLength(1);
    expect(count('psychologist_recurring_blocks')).toBe(1);
    expect(count('psychologist_date_blocks')).toBe(1);
    expect(count('availability', 'insert')).toBe(1);
  });

  test('if the one insert fails, each row is tried on its own as before', async () => {
    const world = seed(4);
    fake.failNext('availability', 'insert', { code: '23505', message: 'duplicate key value' });
    const result = await addNextDayAvailability();
    expect(result.updated).toBe(3);
    expect(strip(fake.rows('availability').filter((r) => r.id !== id(900))).sort(byKey('psychologist_id'))).toEqual(expectedRows(world));
  });
});

// ── controllers/availabilityController.js setBulkAvailability (CH-18) ───────────────────────
describe('setBulkAvailability (POST /api/availability-controller/bulk-set)', () => {
  const { setBulkAvailability } = require('../controllers/availabilityController');
  const P = id(1);
  const call = async (body) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await setBulkAvailability({ body, user: { id: id(99), role: 'admin' } }, res);
    return res;
  };
  const seed = () => fake.reset({
    psychologists: [{ id: P }],
    sessions: [
      { id: id(50), psychologist_id: P, scheduled_date: '2027-01-02', status: 'booked' },
      { id: id(51), psychologist_id: P, scheduled_date: '2027-01-05', status: 'cancelled' },
      { id: id(52), psychologist_id: id(2), scheduled_date: '2027-01-01', status: 'booked' },
    ],
    availability: [{ id: id(60), psychologist_id: P, date: '2027-01-03', time_slots: ['09:00'], is_available: false }],
  });
  const DATA = [
    { date: '2027-01-01', time_slots: ['10:00', '11:00'] },
    { date: '2027-01-02', time_slots: ['10:00'] },
    { date: '2027-01-03', time_slots: ['12:00'] },
    { date: '2027-01-05', time_slots: ['13:00'] },
  ];
  const view = (res) => ({
    status: res.statusCode,
    message: res.body.message,
    successful: strip(res.body.data.successful, ['created_at', 'updated_at']).map((r) => ({ ...r, id: r.id === id(60) ? 'existing' : 'new' })),
    errors: res.body.data.errors,
  });

  test('answers and writes as before: conflicts reported per date, the rest set in order', async () => {
    seed();
    const res = await call({ psychologist_id: P, availability_data: DATA });
    expect(view(res)).toEqual({
      status: 200,
      message: 'Bulk availability set. 3 successful, 1 errors.',
      successful: [
        { id: 'new', psychologist_id: P, date: '2027-01-01', time_slots: ['10:00', '11:00'], is_available: true },
        { id: 'existing', psychologist_id: P, date: '2027-01-03', time_slots: ['12:00'], is_available: true },
        { id: 'new', psychologist_id: P, date: '2027-01-05', time_slots: ['13:00'], is_available: true },
      ],
      errors: [{ date: '2027-01-02', error: 'Date has conflicting sessions' }],
    });
    expect(strip(fake.rows('availability'), ['created_at', 'updated_at', 'id']).sort(byKey('date'))).toEqual([
      { psychologist_id: P, date: '2027-01-01', time_slots: ['10:00', '11:00'], is_available: true },
      { psychologist_id: P, date: '2027-01-03', time_slots: ['12:00'], is_available: true },
      { psychologist_id: P, date: '2027-01-05', time_slots: ['13:00'], is_available: true },
    ]);
  });

  test('with fewer queries: one conflict read and one upsert for any number of dates', async () => {
    seed();
    await call({ psychologist_id: P, availability_data: DATA });
    // One for the conflicts and one for the booked hours that have to stay in their days
    expect(count('sessions', 'select')).toBe(2);
    expect(count('availability', 'upsert')).toBe(1);
  });

  test('a date twice, or a failed upsert: each date on its own, as before', async () => {
    seed();
    const twice = await call({ psychologist_id: P, availability_data: [...DATA, { date: '2027-01-01', time_slots: ['15:00'] }] });
    expect(twice.body.data.successful.map((r) => [r.date, r.time_slots])).toEqual([
      ['2027-01-01', ['10:00', '11:00']], ['2027-01-03', ['12:00']], ['2027-01-05', ['13:00']], ['2027-01-01', ['15:00']],
    ]);
    expect(fake.rows('availability').find((r) => r.date === '2027-01-01').time_slots).toEqual(['15:00']);

    seed();
    fake.failNext('availability', 'upsert', { message: 'batch refused' });
    const res = await call({ psychologist_id: P, availability_data: DATA });
    expect(res.body.message).toBe('Bulk availability set. 3 successful, 1 errors.');
  });
});

// ── services/autoTasksService.js unavailableOverBookings (CH-18) ────────────────────────────
describe('auto tasks: a therapist blocks time over booked sessions → reschedule tasks', () => {
  const { runAutoTasks } = require('../services/autoTasksService');
  const ist = (days) => new Date(Date.now() + 5.5 * 3600e3 + days * 864e5).toISOString().slice(0, 10);
  const recent = new Date().toISOString();

  function seed(blockCount) {
    const blocks = [];
    const sessions = [];
    for (let i = 1; i <= blockCount; i += 1) {
      const p = id(100 + i);
      const date = ist(2 + (i % 5));
      blocks.push({ id: id(200 + i), psychologist_id: p, date, block_entire_day: i % 2 === 0, time_slots: ['10:00'], updated_at: recent });
      sessions.push(
        { id: id(300 + i), psychologist_id: p, client_id: id(400 + i), scheduled_date: date, scheduled_time: '10:00:00', session_type: 'individual', status: 'booked' },
        { id: id(500 + i), psychologist_id: p, client_id: id(600 + i), scheduled_date: date, scheduled_time: '15:00:00', session_type: 'couple', status: 'booked' },
        { id: id(700 + i), psychologist_id: p, client_id: id(800 + i), scheduled_date: date, scheduled_time: '10:00:00', session_type: 'individual', status: 'cancelled' },
        { id: id(900 + i), psychologist_id: p, client_id: id(950 + i), scheduled_date: ist(20), scheduled_time: '10:00:00', session_type: 'individual', status: 'booked' },
      );
    }
    fake.reset({ psychologist_date_blocks: blocks, sessions });
  }
  const unavailableTasks = () => fake.rows('tasks').filter((t) => /^unavailable:/.test(t.auto_key || ''))
    .map((t) => ({ auto_key: t.auto_key, title: t.title, link_id: t.link_id, priority: t.priority })).sort(byKey('auto_key'));

  test('the same tasks as before: the 10:00 session on every blocked day, the 15:00 one on whole-day blocks', async () => {
    seed(4);
    const out = await runAutoTasks({ daily: false });
    expect(out.unavailable).toBe(6);
    const tasks = unavailableTasks();
    expect(tasks).toHaveLength(6);
    expect(tasks.map((t) => t.link_id).sort()).toEqual([id(301), id(302), id(303), id(304), id(502), id(504)].sort());
    tasks.forEach((t) => expect(t.priority).toBe('urgent'));
    expect(tasks.find((t) => t.link_id === id(302)).title).toMatch(/^Reschedule client K-.+ — the therapist is now unavailable on \d{4}-\d{2}-\d{2} at 10:00$/);
  });

  test('with fewer queries: one sessions read for all the blocks', async () => {
    seed(10);
    await runAutoTasks({ daily: false });
    const reads = fake.log.filter((q) => q.table === 'sessions' && q.op === 'select'
      && q.filters.some((f) => f.col === 'psychologist_id')
      && q.filters.some((f) => f.col === 'status' && Array.isArray(f.val) && f.val.includes('upcoming')));
    expect(reads).toHaveLength(1); // was one per block (10)
  });
});

// ── controllers/adminController.js createPsychologist, custom availability (CH-18) ─────────
describe('createPsychologist custom availability (utils/availabilityRows.saveAvailabilityRows)', () => {
  const { saveAvailabilityRows } = require('../utils/availabilityRows');
  const { supabaseAdmin } = require('../config/supabase');
  const P = id(1);

  /** The loop createPsychologist ran before story 13.4c, verbatim. */
  async function before(availabilityRecords) {
    for (const record of availabilityRecords) {
      const { data: existing } = await supabaseAdmin.from('availability').select('id')
        .eq('psychologist_id', record.psychologist_id).eq('date', record.date).single();
      if (existing) {
        await supabaseAdmin.from('availability').update({ time_slots: record.time_slots, updated_at: new Date().toISOString() }).eq('id', existing.id);
      } else {
        await supabaseAdmin.from('availability').insert(record);
      }
    }
  }
  const seedRows = () => ({
    availability: [{ id: id(60), psychologist_id: P, date: '2027-02-02', time_slots: ['09:00'], is_available: false, created_at: 'old' }],
  });
  const RECORDS = [
    { psychologist_id: P, date: '2027-02-01', time_slots: ['10:00'] },
    { psychologist_id: P, date: '2027-02-02', time_slots: ['11:00'] },
    { psychologist_id: P, date: '2027-02-03', time_slots: ['12:00'] },
    { psychologist_id: P, date: '2027-02-01', time_slots: ['13:00'] }, // a weekday item landing on a date item's day
  ];
  const table = () => strip(fake.rows('availability'), ['id', 'updated_at', 'created_at']).sort(byKey('date'));

  test('writes the same rows as the loop did (existing row keeps its id and is_available; a repeated date keeps the later slots)', async () => {
    fake.reset(seedRows());
    await before(RECORDS);
    const old = table();

    fake.reset(seedRows());
    await saveAvailabilityRows(RECORDS);
    expect(table()).toEqual(old);
    expect(fake.rows('availability').find((r) => r.date === '2027-02-02').id).toBe(id(60));
    expect(old.find((r) => r.date === '2027-02-01').time_slots).toEqual(['13:00']);
  });

  test('with fewer queries: one upsert for any number of dates (the loop: a read and a write each)', async () => {
    fake.reset(seedRows());
    await saveAvailabilityRows(RECORDS);
    expect(fake.log.filter((q) => q.table === 'availability')).toHaveLength(1);
    expect(count('availability', 'upsert')).toBe(1);
  });

  test('a failed upsert saves the rows one by one, as before', async () => {
    fake.reset(seedRows());
    await before(RECORDS);
    const old = table();
    fake.reset(seedRows());
    fake.failNext('availability', 'upsert', { message: 'batch refused' });
    await saveAvailabilityRows(RECORDS);
    expect(table()).toEqual(old);
  });

  test('createPsychologist calls it instead of its own loop', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'controllers', 'adminController.js'), 'utf8');
    expect(src).toMatch(/saveAvailabilityRows\(availabilityRecords\)/);
  });
});
