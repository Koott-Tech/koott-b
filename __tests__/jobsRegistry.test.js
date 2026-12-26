/**
 * Story 13.4b, requirement 1 (AD-19; CH-12): every scheduled job koott-b runs is listed once
 * in jobs/registry.js, and nothing schedules business work outside `node worker.js`.
 */
const cron = require('node-cron');
const { runtimeFiles, read } = require('./support/envTestKit.cjs');

const { JOBS, TIMEZONE, LOCK_SPACE, lockKeyOf, byName } = require('../jobs/registry');

// The 15 jobs found on 2026-12-11 (ticket Notes), by their registry names, and listing-refresh
// (story 1.2: the therapist list on a database without pg_net).
const EXPECTED = [
  'daily-booking-report', 'daily-report-check', // story 5.3
  'calendar-sync', 'session-reminders', 'daily-availability', 'calendar-conflict-alert',
  'overbooking-crawler', 'monthly-finance-snapshot', 'booking-recovery', 'security-logs-cleanup',
  'audit-logs-cleanup', 'missing-links-crawler', 'auto-tasks', 'booking-sweeper', 'refund-check',
  'analytics-outbox', 'analytics-purge', 'slot-lock-cleanup', 'listing-refresh',
  'assessment-reports', // story 5.1
  'therapist-sheets', // story 5.2
  'whatsapp-record', // story 7.1
  'client-erasure', // story 5.8
  'closed-day-notices', // parallel AWS story 5.12
  'payouts-without-a-rate', // story 5.8
];

describe('the registry', () => {
  it('lists every job, each once', () => {
    const names = JOBS.map((j) => j.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual([...EXPECTED, 'file-repair'].sort()); // file-repair: parallel AWS story 3.1
  });

  it('gives each job a kebab-case name, a valid schedule, a handler, a lock key and live', () => {
    JOBS.forEach((j) => {
      expect(j.name).toMatch(/^[a-z]+(-[a-z]+)*$/);
      expect(cron.validate(j.schedule)).toBe(true);
      expect(typeof j.handler).toBe('function');
      expect(typeof j.live).toBe('boolean');
      expect(j.lockKey).toEqual(lockKeyOf(j.name));
      expect(byName(j.name)).toBe(j);
    });
    expect(TIMEZONE).toBe('Asia/Kolkata');
    expect(byName('no-such-job')).toBeNull();
  });

  it('derives distinct 32-bit lock keys from the names, all in koott-b\'s lock space', () => {
    const keys = JOBS.map((j) => j.lockKey[1]);
    expect(new Set(keys).size).toBe(keys.length);
    JOBS.forEach((j) => {
      expect(j.lockKey[0]).toBe(LOCK_SPACE);
      expect(Number.isInteger(j.lockKey[1])).toBe(true);
      expect(j.lockKey[1]).toBeGreaterThanOrEqual(-(2 ** 31));
      expect(j.lockKey[1]).toBeLessThan(2 ** 31);
    });
    expect(lockKeyOf('booking-recovery')).toEqual(lockKeyOf('booking-recovery'));
  });

  it('marks every job live that writes data or messages people; listing-refresh does neither', () => {
    expect(JOBS.filter((j) => !j.live).map((j) => j.name)).toEqual(['listing-refresh']);
  });

  it('keeps the older off switches on their jobs', () => {
    const switches = Object.fromEntries(JOBS.filter((j) => j.switch).map((j) => [j.name, j.switch]));
    expect(switches).toEqual({
      'auto-tasks': 'AUTO_TASKS',
      'payouts-without-a-rate': 'AUTO_TASKS',
      'booking-sweeper': 'BOOKING_SWEEPER',
      'analytics-outbox': 'ANALYTICS_OUTBOX_ENABLED',
      'analytics-purge': 'ANALYTICS_OUTBOX_ENABLED',
      'therapist-sheets': 'SHEET_WRITING',
    });
  });
});

describe('no business scheduler outside the worker', () => {
  // In-memory sweeps that only tidy this process's memory or refresh cached metrics (Notes).
  const MEMORY_SWEEPS = [
    'utils/tokenRevocation.js',
    'utils/advancedBotDetector.js',
    'utils/securityMonitor.js',
    'utils/securityNotifications.js',
    'jobs/lock.js', // says every 5 seconds which jobs run, only while one does (story 2.3)
    'utils/switchDoors.js', // no job and no sweep: asks every 2 seconds whether the bookings door is open (story 2.3)
  ];

  const files = runtimeFiles().map((rel) => rel.split('\\').join('/'));
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('only worker.js uses node-cron', () => {
    const users = files.filter((rel) => /require\(\s*['"]node-cron['"]\s*\)|\bcron\.(schedule|createTask)\s*\(/.test(strip(read(rel))));
    expect(users).toEqual(['worker.js']);
  });

  it('setInterval only in the in-memory sweeps', () => {
    const users = files.filter((rel) => /\bsetInterval\s*\(/.test(strip(read(rel))));
    expect(users.filter((rel) => !MEMORY_SWEEPS.includes(rel))).toEqual([]);
  });
});
