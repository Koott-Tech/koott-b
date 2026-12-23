const { previousIstMonth } = require('../utils/istDate');
const { snapshotMonth } = require('./financeDashboard');

const LOG_PREFIX = '[monthlyFinanceSnapshot]';

/**
 * Stores one month's figures: the dashboard's own, for that month (story 5.5). This job used to
 * add up the month by different dates and columns, so it stored other figures than the dashboard
 * showed, and stored 0 when a read failed. Now a failed read throws: the job is reported as
 * failed, and what was stored before stays. A locked month is never touched.
 */
async function generateMonthlySnapshot(year, month) {
  const label = `${year}-${String(month).padStart(2, '0')}`;
  const stored = await snapshotMonth(year, month);
  console.log(`${LOG_PREFIX} ${stored ? 'snapshot saved' : 'snapshot is locked, kept'} for ${label}`);
}

/**
 * The `monthly-finance-snapshot` job (jobs/registry.js; 00:10 IST daily in `node worker.js`,
 * story 13.4b). Nothing here schedules itself.
 */
class MonthlyFinanceSnapshotService {
  /** Snapshots the previous month, so month-end is persisted. */
  async runDaily() {
    // The IST previous month: at 00:10 IST on the 1st a UTC server's clock still reads the
    // last day of the month before (story 12.3).
    const { year, month } = previousIstMonth();
    await generateMonthlySnapshot(year, month);
  }
}

module.exports = new MonthlyFinanceSnapshotService();
module.exports.generateMonthlySnapshot = generateMonthlySnapshot;

