/**
 * Story 5.3 with more than 1,000 rows, one test for each of its readers: the report's sessions and
 * therapists, and where a booking was made. Made-up rows, answered 1,000 at a time in an order that
 * changes when the query leaves it open (support/pagedDatabase.cjs).
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/emailService', () => require('./support/fakeSupabase.cjs').stubModule());

const db = require('./support/pagedDatabase.cjs');
const uuid = (n) => require('./support/manyRows.cjs').uuid(String(n));
const { gather } = require('../services/dailyBookingReport');
const bookedBy = require('../utils/bookedBy');

const [TODAY, YESTERDAY] = ['2026-12-23', '2026-12-22'];
const slot = (n, over = {}) => ({ id: uuid(n), psychologist_id: uuid(9000), session_type: 'individual', status: 'booked', scheduled_date: TODAY, scheduled_time: `${String(9 + (n % 10)).padStart(2, '0')}:00:00`, package_id: null, duration_minutes: 50, ...over });
const many = (n, make) => Array.from({ length: n }, (_, i) => make(i + 1));
const idsOf = (part) => part.groups.flatMap((g) => g.slots.map((s) => s.id));

it('the report has every session of today and of yesterday, once', async () => {
  db.load({ psychologists: [{ id: uuid(9000), first_name: 'Anu', last_name: 'Test' }], packages: [], sessions: [...many(2300, (n) => slot(n)), ...many(1200, (n) => slot(3000 + n, { scheduled_date: YESTERDAY, status: 'completed' }))] });
  const r = await gather(TODAY);
  expect([r.today.total, new Set(idsOf(r.today)).size, r.past.total, new Set(idsOf(r.past)).size, r.past.held]).toEqual([2300, 2300, 1200, 1200, 1200]);
});

it('the report knows the name of every one of 1,300 therapists', async () => {
  db.load({ packages: [], psychologists: many(1300, (n) => ({ id: uuid(5000 + n), first_name: `Name${n}`, last_name: 'Test' })), sessions: many(1300, (n) => slot(n, { psychologist_id: uuid(5000 + n) })) });
  const { groups } = (await gather(TODAY)).today;
  expect(new Set(groups.map((g) => g.name)).size).toBe(1300);
  expect(groups.filter((g) => !/^Name\d+ Test$/.test(g.name))).toEqual([]);
});

it('where each of 1,250 sessions was booked: from its own row, else from its payment', async () => {
  const stored = many(1250, (n) => ({ id: uuid(n), booked_by: null, source: null, payment_id: uuid(3000 + n) }));
  db.load({ sessions: stored, payments: stored.map((s, i) => ({ id: s.payment_id, session_id: s.id, razorpay_order_id: i % 2 ? 'order' : null, razorpay_params: { notes: i % 2 ? {} : { admin_created: true } } })) });
  const list = stored.map(({ id }) => ({ id }));
  await bookedBy.attachBookedBy(list);
  const count = (w) => list.filter((s) => s.booked_by === w).length;
  expect([count('staff'), count('website')]).toEqual([625, 625]);

  db.load({ payments: [], sessions: stored.map((s) => ({ ...s, booked_by: 'record' })) });
  const again = stored.map(({ id }) => ({ id }));
  await bookedBy.attachBookedBy(again);
  expect(again.filter((s) => s.booked_by === 'record')).toHaveLength(1250);
});
