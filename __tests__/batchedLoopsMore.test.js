/**
 * Story 12.3, requirement 4 (epic Decision 2026-12-11; CH-18): the per-row database loops
 * 13.4c left are batched. For each: the same rows are read and written as before, with fewer
 * queries. The rows part of each test passed on the code before the change; the query
 * counts were added with it (13.4c's rule, as in batchedLoops.test.js).
 *
 *   adminController.updatePsychologist            availability per date
 *   availabilityController.syncGoogleCalendar     availability per event, then per date (2 loops)
 *   clientController.getAvailablePsychologists    availability per therapist
 *   clientController.getFreeAssessmentAvailabilityForReschedule   sessions + free_assessments per date
 *   utils/leads.js convertFoundLeads              leads, then tasks, per lead
 *   utils/workingHours.js saveWorkingHours        availability per date + its slot events
 *
 * In-memory Supabase (support/fakeSupabase.cjs) records every query in `log`. Mock data.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockSync = jest.fn();
jest.mock('../utils/googleCalendarService', () => ({ syncCalendarEvents: (...a) => mockSync(...a) }));
const fake = require('./support/fakeSupabase.cjs');
// clientController.js uses `package` as a variable name, which Babel's parser refuses.
const clientController = () => require('./support/journeyApp.cjs')
  .requireWithoutBabel(require('path').join(__dirname, '..', 'controllers', 'clientController.js'), require);

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const strip = (rows, drop = ['id', 'created_at', 'updated_at', 'occurred_at', 'converted_at', 'stage_changed_at', 'completed_at']) =>
  rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !drop.includes(k))));
const byKeys = (...keys) => (a, b) => {
  for (const k of keys) {
    const x = String(a[k]); const y = String(b[k]);
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
const count = (table, op) => fake.log.filter((q) => q.table === table && (!op || q.op === op)).length;

function res() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => jest.restoreAllMocks());
beforeEach(() => { fake.reset({}); mockSync.mockReset(); });

// ── adminController.updatePsychologist (availability per date) ──────────────────────────────
describe('updatePsychologist: availability for each date given', () => {
  const { updatePsychologist } = require('../controllers/adminController');
  const PSY = id(1);
  const slots = (m, e = []) => ({ morning: m, noon: [], evening: e, night: [] });

  test('updates the dates that exist, inserts the rest, skips empty ones; same rows', async () => {
    fake.reset({
      psychologists: [{ id: PSY, first_name: 'Test', last_name: 'Therapist' }],
      availability: [
        { id: id(10), psychologist_id: PSY, date: '2027-01-04', time_slots: ['09:00'], is_available: false },
        { id: id(11), psychologist_id: PSY, date: '2027-01-05', time_slots: ['09:00'], is_available: true },
        { id: id(12), psychologist_id: id(2), date: '2027-01-04', time_slots: ['09:00'], is_available: true },
      ],
    });
    const body = {
      availability: [
        { date: '2027-01-04', timeSlots: slots(['10:00', '11:00']) },
        { date: '2027-01-05', timeSlots: slots(['10:00', '11:00']) },
        { date: '2027-01-06', timeSlots: slots(['10:00'], ['18:00']) },
        { date: '2027-01-07', timeSlots: slots([]) },
        { date: '2027-01-08', timeSlots: slots(['12:00']) },
        { timeSlots: slots(['12:00']) },
      ],
    };
    const r = res();
    await updatePsychologist({ params: { psychologistId: PSY }, body, user: { id: id(900), role: 'admin' } }, r);
    expect(r.statusCode).toBe(200);
    expect(strip(fake.rows('availability')).sort(byKeys('psychologist_id', 'date'))).toEqual([
      { psychologist_id: PSY, date: '2027-01-04', time_slots: ['10:00', '11:00'], is_available: true },
      { psychologist_id: PSY, date: '2027-01-05', time_slots: ['10:00', '11:00'], is_available: true },
      { psychologist_id: PSY, date: '2027-01-06', time_slots: ['10:00', '18:00'], is_available: true },
      { psychologist_id: PSY, date: '2027-01-08', time_slots: ['12:00'], is_available: true },
      { psychologist_id: id(2), date: '2027-01-04', time_slots: ['09:00'], is_available: true },
    ]);
    // One read, one update per distinct slot list, one insert (was a read and a write per date).
    expect(count('availability', 'select')).toBe(1);
    expect(count('availability', 'update')).toBe(1);
    expect(count('availability', 'insert')).toBe(1);
  });

  test('a date given twice ends with the last slots, as before', async () => {
    fake.reset({ psychologists: [{ id: PSY }], availability: [] });
    const body = { availability: [
      { date: '2027-01-04', timeSlots: slots(['10:00']) },
      { date: '2027-01-04', timeSlots: slots(['11:00']) },
    ] };
    await updatePsychologist({ params: { psychologistId: PSY }, body, user: { id: id(900), role: 'admin' } }, res());
    expect(strip(fake.rows('availability'))).toEqual([
      { psychologist_id: PSY, date: '2027-01-04', time_slots: ['11:00'], is_available: true },
    ]);
  });
});

// ── availabilityController.syncGoogleCalendar (per event, then per date) ─────────────────────
describe('syncGoogleCalendar: busy events close overlapping slots', () => {
  const { syncGoogleCalendar } = require('../controllers/availabilityController');
  const PSY = id(1);
  const ev = (title, start, end) => ({ title, start, end });

  test('same slots closed and the same report; later events see earlier ones', async () => {
    fake.reset({
      psychologists: [{ id: PSY, first_name: 'Test', last_name: 'Therapist', google_calendar_credentials: { access_token: 'a' } }],
      availability: [
        { id: id(20), psychologist_id: PSY, date: '2027-01-04', time_slots: ['09:00', '10:00', '11:00', '12:00', '18:00'] },
        { id: id(21), psychologist_id: PSY, date: '2027-01-05', time_slots: ['00:00', '01:00', '10:00'] },
        { id: id(22), psychologist_id: PSY, date: '2027-01-06', time_slots: ['10:00'] },
        { id: id(23), psychologist_id: id(2), date: '2027-01-04', time_slots: ['10:00'] },
      ],
    });
    mockSync.mockResolvedValue({ success: true, syncedAt: 'now', externalEvents: [
      ev('Dentist', '2027-01-04T04:30:00Z', '2027-01-04T05:30:00Z'), // 10:00–11:00 IST
      ev('Lunch', '2027-01-04T05:00:00Z', '2027-01-04T06:30:00Z'), //  10:30–12:00 IST (10:00 already gone)
      ev('Overnight', '2027-01-05T18:00:00Z', '2027-01-06T05:00:00Z'), // 23:30 IST 5th – 10:30 IST 6th
      ev('No row', '2027-01-07T04:30:00Z', '2027-01-07T05:30:00Z'),
      ev('Free day', '2027-01-06T09:30:00Z', '2027-01-06T10:30:00Z'), // 15:00 IST: nothing to close
    ] });
    const r = res();
    await syncGoogleCalendar({ body: { psychologist_id: PSY, start_date: '2027-01-04', end_date: '2027-01-07' } }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.data.blockedSlots).toEqual([
      { date: '2027-01-04', time: '10:00', reason: 'Dentist' },
      { date: '2027-01-04', time: '11:00', reason: 'Lunch' },
      { date: '2027-01-06', time: '10:00', reason: 'Overnight' },
    ]);
    expect(r.body.data.errors).toEqual([]);
    expect(strip(fake.rows('availability')).sort(byKeys('psychologist_id', 'date'))).toEqual([
      { psychologist_id: PSY, date: '2027-01-04', time_slots: ['09:00', '12:00', '18:00'] },
      { psychologist_id: PSY, date: '2027-01-05', time_slots: ['00:00', '01:00', '10:00'] },
      { psychologist_id: PSY, date: '2027-01-06', time_slots: [] },
      { psychologist_id: id(2), date: '2027-01-04', time_slots: ['10:00'] },
    ]);
    // One read for every date, one update per changed day (was a read per event per date and
    // a write per event that closed something).
    expect(count('availability', 'select')).toBe(1);
    expect(count('availability', 'update')).toBe(2);
  });
});

// ── clientController.getAvailablePsychologists (availability per therapist) ─────────────────
describe('getAvailablePsychologists: therapists free on a date', () => {
  const { getAvailablePsychologists } = clientController();

  test('same therapists with the same slots; one availability read', async () => {
    fake.reset({
      psychologists: [1, 2, 3, 4].map((n) => ({ id: id(n), first_name: `T${n}`, shown_on_site: true })),
      availability: [
        { id: id(30), psychologist_id: id(1), date: '2027-01-04', time_slots: ['10:00'], is_available: true },
        { id: id(31), psychologist_id: id(2), date: '2027-01-04', time_slots: [], is_available: true },
        { id: id(32), psychologist_id: id(3), date: '2027-01-04', time_slots: ['11:00'], is_available: false },
        { id: id(33), psychologist_id: id(4), date: '2027-01-05', time_slots: ['11:00'], is_available: true },
        { id: id(34), psychologist_id: id(4), date: '2027-01-04', time_slots: ['12:00', '13:00'], is_available: true },
      ],
    });
    const r = res();
    await getAvailablePsychologists({ query: { date: '2027-01-04' } }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.data.map((p) => [p.id, p.available_slots])).toEqual([
      [id(1), ['10:00']],
      [id(4), ['12:00', '13:00']],
    ]);
    expect(count('availability', 'select')).toBe(1);
  });
});

// ── clientController.getFreeAssessmentAvailabilityForReschedule (bookings per date) ─────────
describe('getFreeAssessmentAvailabilityForReschedule: free-assessment slots for 30 days', () => {
  const { getFreeAssessmentAvailabilityForReschedule } = clientController();
  const USER = id(40);
  const CLIENT = id(41);
  const SESSION = id(42);
  const day = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().split('T')[0]; };

  test('same slots and counts per date; one read per table', async () => {
    const [d1, d2, d3] = [day(1), day(2), day(3)];
    const booked = (date, time, n, extra = {}) => Array.from({ length: n }, () => ({ scheduled_date: date, scheduled_time: time, session_type: 'free_assessment', status: 'booked', ...extra }));
    fake.reset({
      clients: [{ id: CLIENT, user_id: USER }],
      free_assessment_date_configs: [
        { date: d1, time_slots: { morning: ['10:00', '11:00'], evening: ['18:00'] } },
        { date: d2, time_slots: { morning: ['10:00'] } },
        { date: d3, time_slots: {} },
      ],
      sessions: [
        { id: SESSION, client_id: CLIENT, session_type: 'free_assessment', scheduled_date: d1, scheduled_time: '10:00', status: 'booked' },
        ...booked(d1, '11:00', 19),
        ...booked(d2, '10:00', 15),
        ...booked(d2, '10:00', 3, { status: 'cancelled' }),
        ...booked(d1, '18:00', 2, { session_type: 'individual' }),
      ],
      free_assessments: [
        { scheduled_date: d1, scheduled_time: '11:00', status: 'booked' },
        { scheduled_date: d2, scheduled_time: '10:00', status: 'booked' },
        { scheduled_date: d2, scheduled_time: '10:00', status: 'cancelled' },
      ],
    });
    const r = res();
    await getFreeAssessmentAvailabilityForReschedule({ params: { sessionId: SESSION }, user: { id: USER } }, r);
    expect(r.statusCode).toBe(200);
    const slot = (time, current) => ({ time, displayTime: time, availableBookings: 20 - current, maxBookings: 20, currentBookings: current });
    expect(r.body.data.availability).toEqual({
      [d1]: { availableSlots: 2, totalSlots: 3, slots: [slot('10:00', 1), slot('18:00', 0)] },
      [d2]: { availableSlots: 1, totalSlots: 1, slots: [slot('10:00', 16)] },
    });
    // Bookings for every configured date in one read per table (was two reads per date).
    const bookingReads = fake.log.filter((q) => q.table === 'sessions' && q.select !== '*').length;
    expect(bookingReads).toBe(1);
    expect(count('free_assessments', 'select')).toBe(1);
  });
});

// ── utils/leads.js convertFoundLeads (leads then tasks, per lead) ────────────────────────────
describe('convertLeadsForClient → convertFoundLeads: open leads become the client, their call tasks close', () => {
  const leads = require('../utils/leads');

  test('same leads converted and tasks closed; one update per table', async () => {
    const C = { id: id(50) };
    const open = [
      { id: id(51), stage: 'new', meta: null },
      { id: id(52), stage: 'contacted', meta: { from: 'web' } },
      { id: id(53), stage: 'converted', meta: null }, // already converted: not read, not counted
      { id: id(54), stage: 'new', meta: null },
    ];
    fake.reset({
      clients: [{ id: C.id, phone_number: null, email: null, user_id: null }],
      leads: open.map((l) => ({ ...l })),
      tasks: [
        { id: id(61), auto_key: `lead_call:${id(51)}`, status: 'open' },
        { id: id(62), auto_key: `lead_call:${id(52)}`, status: 'cancelled' },
        { id: id(63), auto_key: `lead_call:${id(53)}`, status: 'open' },
        { id: id(64), auto_key: `lead_call:${id(54)}`, status: 'in_progress' },
        { id: id(65), auto_key: 'lead_call:other', status: 'open' },
      ],
    });
    const n = await leads.convertLeadsForClient(C.id, { reason: 'Booked a session' });
    expect(n).toBe(3);
    expect(strip(fake.rows('leads')).sort(byKeys('id'))).toEqual([
      { stage: 'converted', client_id: C.id, meta: { converted_automatically: 'Booked a session' } },
      { stage: 'converted', client_id: C.id, meta: { from: 'web', converted_automatically: 'Booked a session' } },
      { stage: 'converted', meta: null },
      { stage: 'converted', client_id: C.id, meta: { converted_automatically: 'Booked a session' } },
    ]);
    expect(strip(fake.rows('tasks'), ['updated_at', 'completed_at']).sort(byKeys('id'))).toEqual([
      { id: id(61), auto_key: `lead_call:${id(51)}`, status: 'done' },
      { id: id(62), auto_key: `lead_call:${id(52)}`, status: 'cancelled' },
      { id: id(63), auto_key: `lead_call:${id(53)}`, status: 'open' },
      { id: id(64), auto_key: `lead_call:${id(54)}`, status: 'done' },
      { id: id(65), auto_key: 'lead_call:other', status: 'open' },
    ]);
    // One update per distinct meta (null, { from: 'web' }), one tasks update (was one each per lead).
    expect(count('leads', 'update')).toBe(2);
    expect(count('tasks', 'update')).toBe(1);
  });
});

// ── utils/workingHours.js saveWorkingHours (availability per date + slot events) ─────────────
describe('saveWorkingHours: three weeks of days rewritten', () => {
  const { saveWorkingHours } = require('../utils/workingHours');
  const { todayIst, addDaysYmd } = require('../utils/istDate');
  const PSY = id(70);

  test('same availability rows and slot events; one update per distinct day', async () => {
    const today = todayIst();
    fake.reset({
      psychologists: [{ id: PSY, designation: 'therapist', working_hours: null }],
      availability: [
        { id: id(71), psychologist_id: PSY, date: today, time_slots: ['09:00', '22:00'], is_available: true },
        { id: id(72), psychologist_id: PSY, date: addDaysYmd(today, 1), time_slots: [], is_available: false },
        { id: id(73), psychologist_id: PSY, date: addDaysYmd(today, 8), time_slots: ['10:00'], is_available: true },
      ],
      psychologist_recurring_blocks: [],
      psychologist_date_blocks: [],
      slot_events: [],
      sessions: [],
    });
    const weekday = [{ start: '10:00', end: '13:00' }];
    const hours = { days: { mon: weekday, tue: weekday, wed: weekday, thu: weekday, fri: weekday, sat: [{ start: '10:00', end: '12:00' }], sun: [] } };
    const out = await saveWorkingHours(PSY, hours);
    expect(out).toMatchObject({ success: true, updatedDays: 3, createdDays: 19 });
    const rows = strip(fake.rows('availability')).sort(byKeys('date'));
    expect(rows).toHaveLength(22);
    const { slotsForDate } = require('../utils/workingHours');
    const psych = { id: PSY, designation: 'therapist', working_hours: fake.rows('psychologists')[0].working_hours };
    rows.forEach((r) => {
      const want = slotsForDate(psych, r.date);
      expect(r).toEqual({ psychologist_id: PSY, date: r.date, time_slots: want, is_available: want.length > 0 });
    });
    const events = strip(fake.rows('slot_events')).map((e) => `${e.slot_date} ${e.slot_time} ${e.event} ${e.source}`).sort();
    const expected = [];
    rows.forEach((r) => {
      const before = { [today]: ['09:00', '22:00'], [addDaysYmd(today, 1)]: [], [addDaysYmd(today, 8)]: ['10:00'] }[r.date];
      const isNew = before === undefined;
      const { toSqlTime } = require('../utils/slotEvents');
      const was = new Set((before || []).map(toSqlTime));
      const now = new Set(r.time_slots.map(toSqlTime));
      [...now].filter((t) => !was.has(t)).forEach((t) => expected.push(`${r.date} ${t} ${isNew ? 'created' : 'opened'} workingHours.saveWorkingHours`));
      [...was].filter((t) => !now.has(t)).forEach((t) => expected.push(`${r.date} ${t} closed workingHours.saveWorkingHours`));
    });
    expect(events).toEqual(expected.sort());
    // Updates: one per distinct day shape (was one per existing date); slot events: one write
    // for the updated days and one for the new ones (was one per date).
    const shapes = new Set(rows.filter((r) => [today, addDaysYmd(today, 1), addDaysYmd(today, 8)].includes(r.date)).map((r) => JSON.stringify(r.time_slots)));
    expect(count('availability', 'update')).toBe(shapes.size);
    expect(count('slot_events', 'upsert')).toBe(2);
  });
});
