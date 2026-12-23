/**
 * Story 12.3, requirement 2 (port of production 1140635, payout half): the therapist payout
 * list (GET /api/finance/payouts/doctors → financeController.getDoctorPayouts) keeps its date
 * window for every status and pages with a fresh query per page.
 *
 *   - no status: the sessions read is limited to scheduled_date in the range (it read every
 *     date: asking for September returned May to October in production)
 *   - status=completed: scheduled_date in the range (unchanged); status=pending: created_at in
 *     the IST range (unchanged)
 *   - more than one page (1000 rows): each page is its own query (production's reused builder
 *     dropped whole therapists), and every session is counted once
 *   - a no-show that was paid is in the Completed view (H1, answered by story 5.5, criterion 4)
 *
 * Written before the port: the no-status window and the fresh-query-per-page tests failed on
 * the code before it. In-memory Supabase (support/fakeSupabase.cjs). Mock data.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => require('./support/fakeSupabase.cjs').stubModule());
const fake = require('./support/fakeSupabase.cjs');
const { getDoctorPayouts } = require('../controllers/financeController');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PSY = [id(1), id(2), id(3)];
const CLIENT = id(100);

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => jest.restoreAllMocks());

async function call(query) {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  await getDoctorPayouts({ user: { id: id(900), role: 'finance', email: 'finance@e2e.test' }, query, headers: {} }, res);
  return res;
}

let n = 1000;
const session = (psy, date, status, extra = {}) => ({
  id: id((n += 1)),
  psychologist_id: psy,
  client_id: CLIENT,
  session_type: 'individual',
  package_id: null,
  price: 1500,
  scheduled_date: date,
  original_scheduled_date: date,
  status,
  created_at: `${date}T10:00:00+05:30`,
  ...extra,
});

function seed(sessions, history = []) {
  fake.reset({
    psychologists: PSY.map((p, i) => ({ id: p, first_name: `Test${i + 1}`, last_name: 'Therapist', email: `t${i + 1}@e2e.test` })),
    clients: [{ id: CLIENT, first_name: 'Test', last_name: 'Client', email: 'client@e2e.test' }],
    doctor_commissions: PSY.map((p) => ({ psychologist_id: p, is_active: true, effective_from: '2026-01-01', commission_amount_individual: 500 })),
    packages: [],
    sessions,
    commission_history: history,
  });
}

/** The sessions page reads getDoctorPayouts made (the list query, not the lookups). */
const pageReads = () => fake.log.filter((q) => q.table === 'sessions' && q.op === 'select'
  && String(q.select).includes('package_session_number'));
const filtersOf = (q, kind, col) => q.filters.filter((f) => f.kind === kind && f.col === col).map((f) => f.val);
const counted = (res) => Object.fromEntries(res.body.data.payouts.map((p) => [p.psychologist_id, p.total_sessions]));

describe('the date window applies to every status', () => {
  const RANGE = { dateFrom: '2026-09-01', dateTo: '2026-09-30' };
  const inSept = () => [
    session(PSY[0], '2026-09-10', 'booked'),
    session(PSY[0], '2026-09-30', 'completed'),
    session(PSY[1], '2026-09-01', 'no_show'),
  ];
  const outside = () => [
    session(PSY[0], '2026-05-20', 'booked'),
    session(PSY[1], '2026-10-01', 'completed'),
    session(PSY[2], '2026-08-31', 'booked'),
  ];

  test('no status: only sessions dated in the range are listed', async () => {
    seed([...inSept(), ...outside()]);
    const res = await call(RANGE);
    expect(res.statusCode).toBe(200);
    expect(counted(res)).toEqual({ [PSY[0]]: 2, [PSY[1]]: 1 });
    const [q] = pageReads();
    expect(filtersOf(q, 'gte', 'scheduled_date')).toEqual(['2026-09-01']);
    expect(filtersOf(q, 'lte', 'scheduled_date')).toEqual(['2026-09-30']);
  });

  test('status=completed: scheduled_date in the range, work done only', async () => {
    seed([...inSept(), ...outside()]);
    await call({ ...RANGE, status: 'completed' });
    const [q] = pageReads();
    expect(filtersOf(q, 'in', 'status')).toEqual([['completed', 'no_show', 'noshow']]);
    expect(filtersOf(q, 'gte', 'scheduled_date')).toEqual(['2026-09-01']);
    expect(filtersOf(q, 'lte', 'scheduled_date')).toEqual(['2026-09-30']);
  });

  test('status=pending: booked between the IST start and end of the range (as today)', async () => {
    seed([...inSept(), ...outside()]);
    await call({ ...RANGE, status: 'pending' });
    const [q] = pageReads();
    expect(filtersOf(q, 'gte', 'created_at')).toEqual(['2026-09-01T00:00:00+05:30']);
    expect(filtersOf(q, 'lte', 'created_at')).toEqual(['2026-09-30T23:59:59.999+05:30']);
    expect(filtersOf(q, 'gte', 'scheduled_date')).toEqual([]);
  });

  test('a no-show that was paid is in the Completed view, a booked session is not', async () => {
    const paid = (s) => ({ session_id: s.id, commission_amount: 500, session_amount: 1500, payment_status: 'paid' });
    const rows = inSept();
    seed(rows, rows.map(paid));
    const res = await call({ ...RANGE, status: 'completed' });
    expect(counted(res)).toEqual({ [PSY[0]]: 1, [PSY[1]]: 1 });
  });

  test('totals for a range inside one page are what they were before the port (status=completed)', async () => {
    const rows = [...inSept(), ...outside()];
    seed(rows, rows.map((s) => ({ session_id: s.id, commission_amount: 500, session_amount: 1500, payment_status: 'paid' })));
    const res = await call({ ...RANGE, status: 'completed' });
    const [p] = res.body.data.payouts;
    // Recorded on the code before the port: one completed, paid September session (the no-show
    // of the second therapist is new here: story 5.5).
    expect(res.body.data.payouts).toHaveLength(2);
    expect({ id: p.psychologist_id, n: p.total_sessions, company: p.total_company_commission, doctor: p.total_doctor_wallet })
      .toEqual({ id: PSY[0], n: 1, company: 500, doctor: 1000 });
  });
});

describe('paging: more rows than one page', () => {
  // 1,250 sessions in range across three therapists: two pages of the 1000-row cap.
  const many = () => {
    const rows = [];
    for (let i = 0; i < 1250; i += 1) {
      const day = String(1 + (i % 28)).padStart(2, '0');
      rows.push(session(PSY[i % 3], `2026-09-${day}`, 'booked', { created_at: `2026-09-${day}T${String(i % 24).padStart(2, '0')}:00:00+05:30` }));
    }
    return rows;
  };

  test('each page is a fresh query with the whole filter once', async () => {
    seed(many());
    await call({ dateFrom: '2026-09-01', dateTo: '2026-09-30' });
    const pages = pageReads();
    expect(pages).toHaveLength(2);
    expect(pages[0].filters).not.toBe(pages[1].filters); // a new builder, not the first one re-ranged
    pages.forEach((q) => {
      expect(filtersOf(q, 'in', 'status')).toHaveLength(1);
      expect(filtersOf(q, 'gte', 'scheduled_date')).toEqual(['2026-09-01']);
    });
  });

  test('no therapist or session drops out or repeats', async () => {
    const rows = many();
    seed(rows);
    const res = await call({ dateFrom: '2026-09-01', dateTo: '2026-09-30' });
    const expected = {};
    rows.forEach((s) => { expected[s.psychologist_id] = (expected[s.psychologist_id] || 0) + 1; });
    expect(counted(res)).toEqual(expected);
    const ids = res.body.data.payouts.flatMap((p) => p.session_details.map((d) => d.session_id));
    expect(new Set(ids).size).toBe(1250);
    expect(ids).toHaveLength(1250);
  });
});
