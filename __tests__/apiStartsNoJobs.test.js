/**
 * Story 13.4b, requirement 2 (AD-19; CH-12, CH-01): `node server.js` starts no job. Loaded
 * through 13.6's serverApp support with its listen callback run (as a real start does),
 * twice, with every job switch on: node-cron schedules nothing, no timer outside the
 * in-memory sweeps is set, no job touches the database in the 10 minutes after start, and
 * no audit row is deleted. (Before this story the listen callback started ~15 schedulers,
 * several with a run at boot, and deleted audit rows older than 7 days.)
 */
jest.setTimeout(30000);

jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
// One fake database and one cron spy for both starts (each start loads its own modules).
jest.mock('../config/supabase', () => {
  if (!global.__apiJobsFake) global.__apiJobsFake = require('./support/fakeSupabase.cjs');
  return global.__apiJobsFake.mockModule();
});
jest.mock('node-cron', () => {
  const calls = (global.__apiJobsCron = global.__apiJobsCron || []);
  const task = () => ({ start() {}, stop() {}, getNextRun: () => null });
  return {
    schedule: (expr) => { calls.push(['schedule', expr]); return task(); },
    createTask: (expr) => { calls.push(['createTask', expr]); return task(); },
    validate: () => true,
  };
});

const path = require('path');
const ROOT = path.join(__dirname, '..');

const MEMORY_SWEEPS = ['utils/tokenRevocation.js', 'utils/advancedBotDetector.js', 'utils/securityMonitor.js', 'utils/securityNotifications.js'];

/**
 * The koott-b file that called the timer function itself, or null when a library did (an
 * express-rate-limit memory store's cleanup timer, for one).
 */
function callerFile(stack) {
  const frames = String(stack).split('\n').slice(2);
  for (const f of frames) {
    const m = f.match(/\(?((?:\/|[A-Z]:\\)[^():]+):\d+:\d+\)?$/);
    if (!m) continue;
    const file = m[1];
    if (file.includes(`${path.sep}__tests__${path.sep}`)) continue; // a test's own timer wrapper
    if (!file.startsWith(ROOT) || file.includes('node_modules')) return null;
    return path.relative(ROOT, file).split(path.sep).join('/');
  }
  return null;
}

const OLD = '2026-01-01T00:00:00.000Z';

it('two starts with every job switch on: nothing scheduled, no job run, no audit row deleted', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-11T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const timerCallers = [];
  const fakeInterval = global.setInterval;
  const fakeTimeout = global.setTimeout;
  global.setInterval = (...a) => { timerCallers.push(['setInterval', callerFile(new Error().stack)]); return fakeInterval(...a); };
  global.setTimeout = (...a) => { timerCallers.push(['setTimeout', callerFile(new Error().stack)]); return fakeTimeout(...a); };

  try {
    // Load once so the fake exists, then seed it; both starts below share it.
    require('../config/supabase');
    const fake = global.__apiJobsFake;
    fake.reset({
      audit_logs: [
        { id: 'a1', action: 'LOGIN_SUCCESS', timestamp: OLD },
        { id: 'a2', action: 'RECORD_CHANGED', timestamp: OLD },
        { id: 'a3', action: 'UPDATE_STAFF_ROLE', timestamp: OLD },
      ],
    });

    const on = { NODE_ENV: 'production', LIVE_JOBS: 'on', AUTO_TASKS: 'on', BOOKING_SWEEPER: 'on', ANALYTICS_OUTBOX_ENABLED: 'on', SHEET_WRITING: 'on' };
    for (let i = 0; i < 2; i += 1) {
      jest.isolateModules(() => {
        require('./support/serverApp.cjs').loadServer(require, on, { runListenCallback: true });
      });
    }
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(global.__apiJobsCron || []).toEqual([]);
    const business = timerCallers.filter(([, file]) => file && !MEMORY_SWEEPS.includes(file));
    expect(business).toEqual([]);
    // No job's query. The one read a start makes is the Meet account's Google tokens
    // (utils/googleOAuthClient, story 13.4a), which is not a job; and whether migration 0065 is there
    // (services/accountPasswords.reportSetup, story 5.10).
    expect(fake.log.map((e) => `${e.op} ${e.table}`).filter((q) => !['select google_oauth_tokens', 'select password_reset_sent'].includes(q))).toEqual([]);
    expect(fake.rows('audit_logs').map((r) => r.id)).toEqual(['a1', 'a2', 'a3']);
  } finally {
    global.setInterval = fakeInterval;
    global.setTimeout = fakeTimeout;
    jest.useRealTimers();
  }
});
