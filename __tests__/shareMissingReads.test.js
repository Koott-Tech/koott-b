/** Story 5.3, follow-up: the sessions without a share are read whole, from a database that answers 1,000 rows at most. */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const db = require('./support/pagedDatabase.cjs');
const { sessions, people } = require('./support/manyRows.cjs');
const { missing } = require('../services/shareMissingTasks');

const load = (extra = {}) => {
  const rows = sessions().map((s) => ({ ...s, psychologist_id: s.psychologist_id || null, payment_id: null }));
  db.load({ psychologists: people(), sessions: rows, doctor_commissions: [], commission_history: [], packages: [], payments: [], ...extra });
  return rows;
};

test('2,200 held sessions of therapists without a rate sheet: every one, once', async () => {
  const rows = load();
  const want = rows.filter((s) => s.status === 'completed' && s.psychologist_id);
  expect(want).toHaveLength(2200);
  const found = await missing({ waiting: true });
  expect(found.map((s) => s.id).sort()).toEqual(want.map((s) => s.id).sort());
  const november = await missing({ since: '2026-11-01', waiting: true });
  expect(november.length).toBe(want.filter((s) => s.scheduled_date >= '2026-11-01').length);
  expect(new Set(november.map((s) => s.month))).toEqual(new Set(['2026-11']));
}, 60000);

test('a page that fails is no smaller answer', async () => {
  load();
  db.fail({ table: 'sessions', on: 2 });
  await expect(missing()).rejects.toBeTruthy();
});
