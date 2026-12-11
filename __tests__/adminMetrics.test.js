/**
 * Admin Home numbers (controllers/adminMetricsController.js, admin redesign S3.3):
 * the period rules, KPIs for both periods, the funnel and therapist utilisation.
 */

// Every query is recorded (table, calls) and answered by `respond`, per table.
let queries = [];
let respond = {};
const chain = (table) => {
  const rec = { table, calls: [] };
  queries.push(rec);
  const answer = () => {
    const fn = respond[table];
    const out = typeof fn === 'function' ? fn(rec) : fn;
    return { data: null, error: null, count: null, ...(out || {}) };
  };
  const q = {};
  ['select', 'eq', 'neq', 'in', 'not', 'or', 'ilike', 'gte', 'lte', 'lt', 'order', 'limit', 'range'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));

const m = require('../controllers/adminMetricsController');

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const has = (rec, ...call) => rec.calls.some((c) => JSON.stringify(c) === JSON.stringify(call));
const isHead = (rec) => rec.calls.some((c) => c[0] === 'select' && c[2]?.head);
const selectOf = (rec) => rec.calls.find((c) => c[0] === 'select')?.[1] || '';

beforeEach(() => { queries = []; respond = {}; });

describe('periodsOf', () => {
  it('defaults to the last 30 days to today, with the 30 days before as the previous period', () => {
    expect(m.periodsOf({}, '2026-12-07')).toEqual({
      period: { from: '2026-11-08', to: '2026-12-07', days: 30 },
      previous: { from: '2026-10-09', to: '2026-11-07', days: 30 },
    });
  });

  it('takes from and to as IST days, both included; the previous period ends the day before from', () => {
    expect(m.periodsOf({ from: '2026-03-01', to: '2026-03-31' })).toEqual({
      period: { from: '2026-03-01', to: '2026-03-31', days: 31 },
      previous: { from: '2026-01-29', to: '2026-02-28', days: 31 },
    });
    expect(m.periodsOf({ from: '2026-12-07', to: '2026-12-07' }).previous).toEqual({ from: '2026-12-06', to: '2026-12-06', days: 1 });
  });

  it('rejects bad dates, a reversed range and more than a year', () => {
    expect(m.periodsOf({ from: '2026-02-30', to: '2026-03-01' }).error).toMatch(/YYYY-MM-DD/);
    expect(m.periodsOf({ from: '1 Dec', to: '2026-12-01' }).error).toMatch(/YYYY-MM-DD/);
    expect(m.periodsOf({ from: '2026-12-02', to: '2026-12-01' }).error).toMatch(/on or before/);
    expect(m.periodsOf({ from: '2025-01-01', to: '2026-01-02' }).error).toMatch(/at most 366 days/); // 367 days
    expect(m.periodsOf({ from: '2025-01-01', to: '2026-01-01' }).error).toBeUndefined(); // 366 days
  });
});

describe('GET /admin/metrics', () => {
  const P1 = 'p1000000-0000-0000-0000-000000000001';
  const P2 = 'p2000000-0000-0000-0000-000000000002';
  const P3 = 'p3000000-0000-0000-0000-000000000003';

  const setup = () => {
    respond = {
      sessions: (rec) => {
        if (isHead(rec)) {
          if (rec.calls.some((c) => c[0] === 'or')) return { count: 9 };
          if (has(rec, 'in', 'status', ['completed'])) return { count: 5 };
          if (has(rec, 'in', 'status', ['no_show', 'noshow'])) return { count: 2 };
          if (has(rec, 'in', 'status', ['cancelled', 'canceled'])) return { count: 1 };
          return { count: 0 };
        }
        const sel = selectOf(rec);
        if (sel === 'id, client_id') return { data: [{ id: 's1', client_id: 'c1' }, { id: 's9', client_id: 'c1' }, { id: 's8', client_id: 'c3' }] };
        if (has(rec, 'eq', 'status', 'completed')) {
          return { data: [
            { id: 's1', client_id: 'c1', scheduled_date: '2026-11-05', scheduled_time: '10:00:00' },
            { id: 's2', client_id: 'c2', scheduled_date: '2026-11-10', scheduled_time: '10:00:00' },
          ] };
        }
        if (rec.calls.some((c) => c[0] === 'in' && c[1] === 'client_id')) {
          return { data: [
            { id: 's1', client_id: 'c1', booking_created_at: '2026-11-01T04:00:00Z' },
            { id: 's3', client_id: 'c1', booking_created_at: '2026-11-20T05:00:00Z' },          // 15 days after s1: again
            { id: 's2', client_id: 'c2', booking_created_at: '2026-11-02T04:00:00Z' },
            { id: 's4', client_id: 'c2', booking_created_at: null, created_at: '2026-12-25T05:00:00Z' }, // 45 days after: not
          ] };
        }
        if (sel.startsWith('id, psychologist_id')) {
          return { data: [
            { id: 'u1', psychologist_id: P1, session_type: 'individual', status: 'completed' }, // 50 + 10
            { id: 'u2', psychologist_id: P1, session_type: 'couple', status: 'booked' },        // 80 + 10
            { id: 'u3', psychologist_id: P3, session_type: 'individual', status: 'no_show' },
          ] };
        }
        return { data: [] };
      },
      payments: { data: [{ id: 'pay1', amount: 1000 }, { id: 'pay2', amount: '500.50' }] },
      clients: { count: 3 },
      leads: { count: 4 },
      availability: { data: [
        { psychologist_id: P1, date: '2026-11-03', time_slots: ['9:00 AM', '10:00 AM', '11:00 AM'], is_available: true },
        { psychologist_id: P2, date: '2026-11-03', time_slots: ['9:00 AM'], is_available: false },
      ] },
      psychologists: { data: [{ id: P1, first_name: 'Anu', last_name: 'R' }, { id: P3, first_name: 'Bina', last_name: '' }] },
    };
  };

  it('answers 400 for a period longer than a year, without querying', async () => {
    const r = res();
    await m.getMetrics({ query: { from: '2024-01-01', to: '2026-01-01' }, user: { role: 'admin' } }, r);
    expect(r.statusCode).toBe(400);
    expect(r.body.success).toBe(false);
    expect(queries).toHaveLength(0);
  });

  it('returns periods, KPIs for both periods, the funnel and utilisation', async () => {
    setup();
    const r = res();
    await m.getMetrics({ query: { from: '2026-11-01', to: '2026-11-30' }, user: { role: 'admin' } }, r);
    expect(r.statusCode).toBe(200);
    const d = r.body.data;
    expect(Object.keys(d).sort()).toEqual(['funnel', 'kpis', 'period', 'previous', 'utilisation']);
    expect(d.period).toEqual({ from: '2026-11-01', to: '2026-11-30', days: 30 });
    expect(d.previous).toEqual({ from: '2026-10-02', to: '2026-10-31', days: 30 });
    const k = { bookings: 9, completed: 5, noShows: 2, cancelled: 1, revenue: 1500.5, newClients: 3, newLeads: 4 };
    expect(d.kpis).toEqual({ current: k, previous: k });
    expect(d.funnel).toEqual({ leads: 4, booked: 2, completed: 2, bookedAgain: 1 });
    expect(d.utilisation).toEqual([
      { therapistId: P1, name: 'Anu R', bookedHours: 2.5, openHours: 3, rate: 0.833 },
      { therapistId: P3, name: 'Bina', bookedHours: 1, openHours: 0, rate: null },
    ]);
  });

  it('bounds every query by IST days: scheduled dates, and instants from IST midnight', async () => {
    setup();
    await m.getMetrics({ query: { from: '2026-11-01', to: '2026-11-30' }, user: { role: 'admin' } }, res());
    const leadRanges = queries.filter((q) => q.table === 'leads').map((q) => q.calls.filter((c) => ['gte', 'lt'].includes(c[0])));
    expect(leadRanges).toEqual(expect.arrayContaining([
      [['gte', 'created_at', '2026-10-31T18:30:00.000Z'], ['lt', 'created_at', '2026-11-30T18:30:00.000Z']],
      [['gte', 'created_at', '2026-10-01T18:30:00.000Z'], ['lt', 'created_at', '2026-10-31T18:30:00.000Z']],
    ]));
    const completedHeads = queries.filter((q) => q.table === 'sessions' && isHead(q) && has(q, 'in', 'status', ['completed']));
    expect(completedHeads.map((q) => q.calls.filter((c) => ['gte', 'lte'].includes(c[0])))).toEqual(expect.arrayContaining([
      [['gte', 'scheduled_date', '2026-11-01'], ['lte', 'scheduled_date', '2026-11-30']],
      [['gte', 'scheduled_date', '2026-10-02'], ['lte', 'scheduled_date', '2026-10-31']],
    ]));
    const bookedHead = queries.find((q) => q.table === 'sessions' && isHead(q) && q.calls.some((c) => c[0] === 'or'));
    expect(bookedHead.calls.find((c) => c[0] === 'or')[1]).toBe(
      'and(booking_created_at.gte."2026-10-31T18:30:00.000Z",booking_created_at.lt."2026-11-30T18:30:00.000Z"),'
      + 'and(booking_created_at.is.null,created_at.gte."2026-10-31T18:30:00.000Z",created_at.lt."2026-11-30T18:30:00.000Z")',
    );
    // Revenue: paid statuses only
    expect(queries.find((q) => q.table === 'payments').calls).toEqual(expect.arrayContaining([['in', 'status', ['paid', 'success', 'completed', 'cash']]]));
    // Utilisation leaves cancelled sessions out
    const util = queries.find((q) => q.table === 'sessions' && selectOf(q).startsWith('id, psychologist_id'));
    expect(util.calls).toEqual(expect.arrayContaining([['not', 'status', 'in', '(cancelled,canceled)']]));
  });

  it('a failing query is a 500 without details', async () => {
    respond = { leads: { error: { message: 'boom' } } };
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = res();
    await m.getMetrics({ query: { from: '2026-11-01', to: '2026-11-30' }, user: { role: 'admin' } }, r);
    spy.mockRestore();
    expect(r.statusCode).toBe(500);
    expect(r.body).toEqual({ success: false, message: 'Could not load the numbers.', code: 'INTERNAL_ERROR' });
  });
});
