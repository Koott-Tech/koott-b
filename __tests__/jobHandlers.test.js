/**
 * Story 13.4b, requirements 1 and 12: each registry job calls the work its own module did
 * before this story (the same function, nothing more), and the two log cleanups and the
 * daily availability job behave as before. Services are mocked; no database.
 */
jest.mock('../services/calendarSyncService', () => ({ syncAllPsychologists: jest.fn() }));
jest.mock('../services/sessionReminderService', () => ({ checkAndSendReminders: jest.fn() }));
jest.mock('../services/dailyCalendarConflictAlert', () => ({ checkForConflicts: jest.fn() }));
jest.mock('../services/overbookingCrawlerService', () => ({ run: jest.fn() }));
jest.mock('../services/monthlyFinanceSnapshotService', () => ({ runDaily: jest.fn() }));
jest.mock('../jobs/recoveryJob', () => ({ runRecoveryJob: jest.fn() }));
jest.mock('../jobs/auditLogsCleanupJob', () => ({ runAuditLogsCleanup: jest.fn() }));
jest.mock('../jobs/listingRefreshJob', () => ({ runListingRefresh: jest.fn() }));
jest.mock('../jobs/fileRepairJob', () => ({ runFileRepair: jest.fn() }));
jest.mock('../jobs/clientErasureJob', () => ({ runClientErasure: jest.fn() }));
jest.mock('../jobs/dailyCrawlerJob', () => ({ runDailyCrawler: jest.fn() }));
jest.mock('../services/halfDoneBookings', () => ({ tellOperations: jest.fn(async () => ({ success: true })) }));
jest.mock('../services/autoTasksService', () => ({ runAutoTasks: jest.fn() }));
jest.mock('../services/sessionCreationService', () => ({ sweepUnfinishedBookings: jest.fn() }));
jest.mock('../services/staffBookings', () => ({ finishLostWork: jest.fn(async () => 0) }));
jest.mock('../services/dailyBookingReport', () => ({ sendDailyBookingReport: jest.fn(), checkDailyBookingReport: jest.fn() }));
jest.mock('../services/closedDayNotices', () => ({ sendClosedDayNotices: jest.fn() }));
jest.mock('../services/payoutsWithoutARate', () => ({ tellFinance: jest.fn() }));
jest.mock('../analytics/analyticsWorker', () => ({ processBatch: jest.fn(), purge: jest.fn() }));
jest.mock('../utils/razorpayRefunds', () => ({ checkOpenRefunds: jest.fn() }));
jest.mock('../utils/whatsapp/record', () => ({ tidyRecord: jest.fn() }));
jest.mock('../services/assessmentReportService', () => ({ sendWaitingReports: jest.fn() }));
jest.mock('../services/therapistSheets', () => ({ writeWaitingSessions: jest.fn() }));
jest.mock('../services/slotLockService', () => ({ releaseExpiredSlots: jest.fn(async () => {}), cleanupAbandonedPendingPayments: jest.fn(async () => {}) }));
jest.mock('../utils/defaultAvailabilityService', () => ({
  addNextDayAvailability: jest.fn(async () => ({ success: true, message: 'ok', updated: 2, skipped: 0 })),
  cleanupPastAvailability: jest.fn(async () => ({ success: true, message: 'ok', deleted: 3 })),
}));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const { JOBS, byName } = require('../jobs/registry');

const WIRING = {
  'file-repair': ['../jobs/fileRepairJob', 'runFileRepair'],
  'calendar-sync': ['../services/calendarSyncService', 'syncAllPsychologists'],
  'session-reminders': ['../services/sessionReminderService', 'checkAndSendReminders'],
  'calendar-conflict-alert': ['../services/dailyCalendarConflictAlert', 'checkForConflicts'],
  'overbooking-crawler': ['../services/overbookingCrawlerService', 'run'],
  'monthly-finance-snapshot': ['../services/monthlyFinanceSnapshotService', 'runDaily'],
  'booking-recovery': ['../jobs/recoveryJob', 'runRecoveryJob'],
  'audit-logs-cleanup': ['../jobs/auditLogsCleanupJob', 'runAuditLogsCleanup'],
  'missing-links-crawler': ['../jobs/dailyCrawlerJob', 'runDailyCrawler'],
  'auto-tasks': ['../services/autoTasksService', 'runAutoTasks'],
  'booking-sweeper': ['../services/sessionCreationService', 'sweepUnfinishedBookings'],
  'analytics-outbox': ['../analytics/analyticsWorker', 'processBatch'],
  'analytics-purge': ['../analytics/analyticsWorker', 'purge'],
  'listing-refresh': ['../jobs/listingRefreshJob', 'runListingRefresh'],
  'refund-check': ['../utils/razorpayRefunds', 'checkOpenRefunds'],
  'daily-booking-report': ['../services/dailyBookingReport', 'sendDailyBookingReport'],
  'daily-report-check': ['../services/dailyBookingReport', 'checkDailyBookingReport'],
  'assessment-reports': ['../services/assessmentReportService', 'sendWaitingReports'],
  'therapist-sheets': ['../services/therapistSheets', 'writeWaitingSessions'],
  'client-erasure': ['../jobs/clientErasureJob', 'runClientErasure'],
  'closed-day-notices': ['../services/closedDayNotices', 'sendClosedDayNotices'],
  'payouts-without-a-rate': ['../services/payoutsWithoutARate', 'tellFinance'],
  'whatsapp-record': ['../utils/whatsapp/record', 'tidyRecord'],
};

beforeEach(() => jest.clearAllMocks());

it.each(Object.entries(WIRING))('%s calls %s', async (name, [mod, fn]) => {
  await byName(name).handler();
  expect(require(mod)[fn]).toHaveBeenCalledTimes(1);
});

it('booking-sweeper looks after the staff bookings too, also when the website ones fail', async () => {
  const { finishLostWork } = require('../services/staffBookings');
  require('../services/sessionCreationService').sweepUnfinishedBookings.mockRejectedValueOnce(new Error('no answer'));
  await expect(byName('booking-sweeper').handler()).rejects.toThrow('no answer');
  expect(finishLostWork).toHaveBeenCalledTimes(1);
});

it('missing-links-crawler gives Operations its tasks after the check of today, also when that fails', async () => {
  const { tellOperations } = require('../services/halfDoneBookings');
  const { runDailyCrawler } = require('../jobs/dailyCrawlerJob');
  tellOperations.mockClear();
  runDailyCrawler.mockImplementationOnce(async () => { expect(tellOperations).not.toHaveBeenCalled(); throw new Error('no answer'); });
  await expect(byName('missing-links-crawler').handler()).rejects.toThrow('no answer');
  expect(tellOperations).toHaveBeenCalledTimes(1);
  tellOperations.mockResolvedValueOnce({ success: false, reason: '1 of 2 tasks not written' });
  await expect(byName('missing-links-crawler').handler()).resolves.toMatchObject({ success: false });
});

it('slot-lock-cleanup releases expired slots, then closes abandoned payments', async () => {
  const slots = require('../services/slotLockService');
  const order = [];
  slots.releaseExpiredSlots.mockImplementation(async () => { order.push('release'); });
  slots.cleanupAbandonedPendingPayments.mockImplementation(async () => { order.push('abandoned'); });
  await byName('slot-lock-cleanup').handler();
  expect(order).toEqual(['release', 'abandoned']);
});

it('daily-availability adds the day 3 weeks out, then removes past days; one run at a time', async () => {
  const avail = require('../utils/defaultAvailabilityService');
  const svc = require('../services/dailyAvailabilityService');
  await byName('daily-availability').handler();
  expect(avail.addNextDayAvailability).toHaveBeenCalledTimes(1);
  expect(avail.cleanupPastAvailability).toHaveBeenCalledTimes(1);
  let finish;
  avail.addNextDayAvailability.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
  const first = svc.runDaily();
  await svc.runDaily(); // skipped: the first is still running
  finish({ success: false, message: 'none' });
  await first;
  expect(avail.addNextDayAvailability).toHaveBeenCalledTimes(2);
});

it('every job is wired', () => {
  const covered = new Set([...Object.keys(WIRING), 'slot-lock-cleanup', 'daily-availability', 'security-logs-cleanup']);
  expect(JOBS.map((j) => j.name).filter((n) => !covered.has(n))).toEqual([]);
});

describe('security-logs-cleanup', () => {
  const fake = require('./support/fakeSupabase.cjs');
  const NOW = new Date('2026-12-11T00:00:00Z');
  const daysAgo = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();
  beforeEach(() => jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout'] }));
  afterEach(() => jest.useRealTimers());

  it('deletes security logs past SECURITY_LOG_RETENTION_DAYS (90), nothing else', async () => {
    fake.reset({ security_logs: [{ id: 's-89', timestamp: daysAgo(89) }, { id: 's-91', timestamp: daysAgo(91) }, { id: 's-400', timestamp: daysAgo(400) }] });
    const res = await byName('security-logs-cleanup').handler();
    expect(res).toMatchObject({ success: true, deleted: 2 });
    expect(fake.rows('security_logs').map((r) => r.id)).toEqual(['s-89']);
  });

  it('a database without security_logs: nothing to do, a successful run', async () => {
    fake.reset({});
    fake.failNext('security_logs', 'select', { code: '42P01', message: 'relation "security_logs" does not exist' });
    expect(await byName('security-logs-cleanup').handler()).toEqual({ success: true, deleted: 0 });
  });

  it('another error is a failed run', async () => {
    fake.reset({});
    fake.failNext('security_logs', 'select', { code: '57014', message: 'timeout' });
    expect(await byName('security-logs-cleanup').handler()).toMatchObject({ success: false });
  });
});
