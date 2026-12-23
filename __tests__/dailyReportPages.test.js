/**
 * Story 5.3, criterion 3: a day with more than 1,000 sessions is whole in the report, though the
 * database answers 1,000 rows a request and rows of one time come in any order.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const db = require('./support/pagedDatabase.cjs');
const { gather } = require('../services/dailyBookingReport');

const rows = (day, many) => Array.from({ length: many }, (_, i) => ({
  id: `${day}-${String(i).padStart(5, '0')}`, scheduled_date: day, scheduled_time: '10:00:00', status: 'booked', session_type: 'individual', psychologist_id: `t${i % 3}`, package_id: null, duration_minutes: null,
}));

it('2,300 today and 1,001 yesterday: each once', async () => {
  db.load({ sessions: [...rows('2026-12-23', 2300), ...rows('2026-12-22', 1001)], psychologists: [0, 1, 2].map((n) => ({ id: `t${n}`, first_name: 'T', last_name: String(n) })), packages: [] });
  const { today, past } = await gather('2026-12-23');
  const ids = (part) => part.groups.flatMap((g) => g.slots.map((s) => s.id));
  expect([today.total, past.total]).toEqual([2300, 1001]);
  expect([new Set(ids(today)).size, new Set(ids(past)).size]).toEqual([2300, 1001]);
});
