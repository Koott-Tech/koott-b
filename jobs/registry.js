/**
 * Every scheduled job koott-b runs, in one list (story 13.4b; AD-19). Only `node worker.js`
 * schedules them; the API process starts none.
 *
 * Each entry:
 *   name      kebab-case, unique; `node worker.js --run <name>` runs it once
 *   schedule  a cron expression (six fields: the first is seconds) read in Asia/Kolkata (IST), whatever the server's TZ
 *   handler   the work, as the job's own module does it (required lazily, so loading the
 *             registry loads no service)
 *   atStart   true for a job that also runs once when the worker starts (a night that was missed);
 *             it has to know itself what is done already
 *   lockKey   [space, key] for pg_try_advisory_lock(int, int), derived from the name
 *   live      true when the job writes business data or messages people; live jobs run only with
 *             LIVE_JOBS=on (config/env.js), off by default on a laptop and in CI
 *   switch    an older per-job off switch (BOOKING_SWEEPER, AUTO_TASKS,
 *             ANALYTICS_OUTBOX_ENABLED, SHEET_WRITING): set to off, the job stays off even with LIVE_JOBS=on
 *   reportAfter  for a job that runs often: a failure is reported once, when this many runs in a
 *             row have failed, and again only after a run that worked. 1, for a job that runs once a
 *             day: every failure. Without it, only a thrown error is reported, not { success: false }
 *
 * Times are those the job's code or comment stated before this story; the ones that had no
 * time zone ran 5h30m late on a UTC server (CH-12). The two log cleanups ran every 7 days
 * from boot, which has no fixed time; they now run on Sunday at 03:00 IST.
 */
const crypto = require('crypto');
const env = require('../config/env');

const TIMEZONE = 'Asia/Kolkata';

/** First key of every koott-b job lock ('Koot'), so no other advisory lock user collides. */
const LOCK_SPACE = 0x4b6f6f74;

/** The job's lock key: [LOCK_SPACE, a signed 32-bit number from the name's SHA-256]. */
function lockKeyOf(name) {
  return [LOCK_SPACE, crypto.createHash('sha256').update(`koott-job:${name}`).digest().readInt32BE(0)];
}

const job = (name, schedule, handler, { live = true, switch: offSwitch = null, reportAfter = null, atStart = false, doc } = {}) => Object.freeze({
  name,
  schedule,
  handler,
  lockKey: Object.freeze(lockKeyOf(name)),
  live,
  switch: offSwitch,
  reportAfter,
  atStart,
  doc,
});

const JOBS = Object.freeze([
  job('calendar-sync', `*/${env.CALENDAR_SYNC_INTERVAL_MINUTES} * * * *`,
    () => require('../services/calendarSyncService').syncAllPsychologists(),
    { reportAfter: 3, doc: "Reads therapists' Google calendars into their availability (CALENDAR_SYNC_INTERVAL_MINUTES, default every 15 minutes)" }),

  job('session-reminders', '0 * * * *',
    () => require('../services/sessionReminderService').checkAndSendReminders(),
    { reportAfter: 2, doc: 'WhatsApp reminders for sessions in the next 2 hours (hourly)' }),

  job('daily-availability', '0 0 * * *',
    () => require('../services/dailyAvailabilityService').runDaily(),
    { atStart: true, reportAfter: 1, doc: 'Adds the day 3 weeks out to every default availability, and the days that earlier nights missed (00:00 IST, and when the worker starts)' }),

  job('calendar-conflict-alert', '0 1 * * *',
    () => require('../services/dailyCalendarConflictAlert').checkForConflicts(),
    { doc: 'Logs Google Calendar clashes with open slots and same-slot double bookings; re-syncs the calendars it reads (01:00 IST)' }),

  job('overbooking-crawler', '30 5 * * *',
    () => require('../services/overbookingCrawlerService').run(),
    { reportAfter: 1, doc: 'Emails operations a list of future double-booked slots, only when there are some (05:30 IST)' }),

  job('monthly-finance-snapshot', '10 0 * * *',
    () => require('../services/monthlyFinanceSnapshotService').runDaily(),
    { doc: "Saves the previous month's finance snapshot (00:10 IST daily)" }),

  job('booking-recovery', '*/5 * * * *',
    () => require('./recoveryJob').runRecoveryJob(),
    { doc: 'Creates the session of a paid booking that has none (every 5 minutes)' }),

  job('refund-check', '*/3 * * * *',
    () => require('../utils/razorpayRefunds').checkOpenRefunds(),
    { reportAfter: 3, doc: "Settles refunds Razorpay gave no answer about from its own list, and finishes ones that were cut off (every 3 minutes)" }),

  job('security-logs-cleanup', '0 3 * * 0',
    () => require('./securityLogsCleanupJob').runSecurityLogsCleanup(),
    { doc: 'Deletes security logs past SECURITY_LOG_RETENTION_DAYS (Sunday 03:00 IST)' }),

  job('audit-logs-cleanup', '0 3 * * 0',
    () => require('./auditLogsCleanupJob').runAuditLogsCleanup(),
    { doc: 'Deletes audit entries past AUDIT_LOG_RETENTION_DAYS, protected ones past AUDIT_LOG_PROTECTED_RETENTION_DAYS (Sunday 03:00 IST)' }),

  job('missing-links-crawler', '0 0 * * *',
    async () => {
      // One after the other: the first repairs links of today, which the second then finds. A fault in it does not stop the second.
      const [today] = await Promise.allSettled([require('./dailyCrawlerJob').runDailyCrawler()]);
      const [halfDone] = await Promise.allSettled([require('../services/halfDoneBookings').tellOperations()]);
      const failed = [today, halfDone].find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
      return halfDone.value?.success === false ? halfDone.value : today.value;
    },
    { reportAfter: 1, doc: "Emails staff today's sessions missing a calendar event, Meet link, email or WhatsApp, and gives Operations one task for each new booking ahead that is half done (00:00 IST)" }),

  job('daily-booking-report', '0 0 * * *',
    () => require('../services/dailyBookingReport').sendDailyBookingReport(),
    { atStart: true, doc: "Emails DAILY_REPORT_RECIPIENTS today's bookings and yesterday's sessions as an Excel file, once a day (00:00 IST, and when the worker starts after a missed night)" }),

  job('daily-report-check', '5-59/10 * * * *',
    () => require('../services/dailyBookingReport').checkDailyBookingReport(),
    { reportAfter: 3, doc: "Sends today's booking report when it was cut off or never begun, or tells the alert address (every 10 minutes)" }),

  job('auto-tasks', '*/15 * * * *',
    () => require('../services/autoTasksService').runAutoTasks(),
    { switch: 'AUTO_TASKS', reportAfter: 3, doc: 'Creates the automatic staff tasks (every 15 minutes)' }),

  job('payouts-without-a-rate', '40 9-20 * * *',
    () => require('../services/payoutsWithoutARate').tellFinance(),
    { switch: 'AUTO_TASKS', reportAfter: 3, doc: 'Tells Finance and Admin, one task per therapist and at most one message a day, that payouts wait because no rate is entered (hourly, 09:40 to 20:40 IST)' }),

  // Not at the minutes of calendar-sync, so that it seldom finds an event half written down.
  job('closed-day-notices', '3-59/5 * * * *',
    () => require('../services/closedDayNotices').sendClosedDayNotices(),
    { reportAfter: 3, doc: 'Tells therapists that their Google Calendar closed days, soon after and the evening before, and Operations about sessions booked on them (every 5 minutes)' }),

  job('booking-sweeper', '*/2 * * * *',
    async () => {
      // Each on its own: a fault in one does not keep the other from its bookings.
      const [website, staff] = await Promise.allSettled([
        require('../services/sessionCreationService').sweepUnfinishedBookings(),
        require('../services/staffBookings').finishLostWork(),
      ]);
      const failed = [website, staff].find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
      return website.value;
    },
    { switch: 'BOOKING_SWEEPER', reportAfter: 3, doc: 'Finishes the Meet link, email and WhatsApp of website and staff bookings whose after-booking work was lost (every 2 minutes)' }),

  job('assessment-reports', '* * * * *',
    () => require('../services/assessmentReportService').sendWaitingReports(),
    { doc: 'Emails staff the report of each submitted assessment, and tries failed ones again (every minute)' }),

  job('therapist-sheets', '25 * * * *',
    () => require('../services/therapistSheets').writeWaitingSessions(),
    { switch: 'SHEET_WRITING', doc: "Writes completed sessions that are not in their therapist's Google Sheet yet (hourly)" }),

  job('analytics-outbox', '* * * * *',
    () => require('../analytics/analyticsWorker').processBatch(),
    { switch: 'ANALYTICS_OUTBOX_ENABLED', doc: 'Turns verified payments into analytics events (every minute)' }),

  job('analytics-purge', '20 3 * * *',
    () => require('../analytics/analyticsWorker').purge(),
    { switch: 'ANALYTICS_OUTBOX_ENABLED', doc: 'Analytics retention: clears old IPs and click ids, deletes old events (03:20 IST)' }),

  job('slot-lock-cleanup', '*/10 * * * *',
    async () => {
      const { releaseExpiredSlots, cleanupAbandonedPendingPayments } = require('../services/slotLockService');
      await releaseExpiredSlots();
      await cleanupAbandonedPendingPayments();
    },
    { doc: 'Releases expired slot holds and closes abandoned pending payments (every 10 minutes)' }),

  job('file-repair', '30 * * * * *',
    () => require('./fileRepairJob').runFileRepair(),
    { reportAfter: 10, doc: 'With STORAGE_MODE=both: copies files one store missed, and finishes deletes (every minute)' }),

  job('client-erasure', '45 */2 * * * *',
    () => require('./clientErasureJob').runClientErasure(),
    { reportAfter: 10, doc: 'Removes the files, calendar entries and Google Sheet rows of deleted clients (every 2 minutes)' }),

  job('whatsapp-record', '*/5 * * * *',
    () => require('../utils/whatsapp/record').tidyRecord(),
    { reportAfter: 3, doc: 'Marks WhatsApp messages left without an answer as not known, for staff, and deletes lines older than 90 days (every 5 minutes)' }),

  // Not live: it messages no one and changes no business data, it only tells this database's own
  // koott-b to read the therapist list again. Off, a stack without pg_net shows an old list.
  job('listing-refresh', '*/20 * * * * *',
    () => require('./listingRefreshJob').runListingRefresh(),
    { live: false, reportAfter: 6, doc: 'Refreshes the therapist list after a change, on a database without pg_net (every 20 seconds)' }),
]);

const byName = (name) => JOBS.find((j) => j.name === name) || null;

module.exports = { JOBS, TIMEZONE, LOCK_SPACE, lockKeyOf, byName };
