/**
 * Story 13.4b, requirement 3 (AD-19; CH-12): `node worker.js` schedules every registry job in
 * Asia/Kolkata and runs none at start; each job's next run is the same instant whether the
 * server's TZ is UTC or Asia/Kolkata, at the IST time the job's code or comment stated; on
 * SIGTERM it schedules nothing more and waits up to 25 seconds for a running job.
 *
 * Clocks are fixed instants (13.2's rule: new Date('…Z')).
 */
const path = require('path');
const { spawnSync } = require('child_process');
const { JOBS, TIMEZONE } = require('../jobs/registry');
const { createRunner } = require('../jobs/runner');
const worker = require('../worker');

const silent = { info() {}, warn() {}, error() {} };

/** Each job's next run from `now`, in a process whose TZ is `tz` (support/workerNextRuns.cjs). */
function nextRunsAt(now, tz) {
  const r = spawnSync(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), path.join(__dirname, 'support', 'workerNextRuns.cjs'), now.toISOString()], {
    cwd: path.join(__dirname, '..'),
    env: { PATH: process.env.PATH, TZ: tz, NODE_ENV: 'test', LOG_LEVEL: 'silent' },
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`workerNextRuns failed under TZ=${tz}: ${r.stderr}`);
  const { localHour, ran, next } = JSON.parse(r.stdout);
  return { out: next, ran, localHour };
}

describe('schedules in IST, whatever TZ the server has', () => {
  // Friday 11 December 2026, 15:30 IST.
  const NOW = new Date('2026-12-11T10:00:00Z');
  const utc = nextRunsAt(NOW, 'UTC');
  const ist = nextRunsAt(NOW, 'Asia/Kolkata');

  it('really ran under two time zones', () => {
    expect(utc.localHour).toBe(10);
    expect(ist.localHour).toBe(15);
  });

  it('gives every job the same next run under TZ=UTC and TZ=Asia/Kolkata', () => {
    expect(Object.keys(utc.out)).toHaveLength(JOBS.length);
    expect(utc.out).toEqual(ist.out);
  });

  it('keeps the IST time each job stated', () => {
    expect(utc.out).toEqual({
      'daily-availability': '2026-12-11T18:30:00.000Z', // 00:00 IST, 12 Dec
      'missing-links-crawler': '2026-12-11T18:30:00.000Z', // 00:00 IST
      'daily-booking-report': '2026-12-11T18:30:00.000Z', // 00:00 IST (story 5.3)
      'daily-report-check': '2026-12-11T10:05:00.000Z', // every 10 minutes, at 5, 15, … (story 5.3)
      'monthly-finance-snapshot': '2026-12-11T18:40:00.000Z', // 00:10 IST
      'calendar-conflict-alert': '2026-12-11T19:30:00.000Z', // 01:00 IST
      'analytics-purge': '2026-12-11T21:50:00.000Z', // 03:20 IST
      'overbooking-crawler': '2026-12-12T00:00:00.000Z', // 05:30 IST
      'refund-check': '2026-12-11T10:03:00.000Z', // every 3 minutes
      'security-logs-cleanup': '2026-12-12T21:30:00.000Z', // Sunday 13 Dec, 03:00 IST
      'audit-logs-cleanup': '2026-12-12T21:30:00.000Z', // Sunday 13 Dec, 03:00 IST
      'session-reminders': '2026-12-11T10:30:00.000Z', // 16:00 IST, on the IST hour
      'calendar-sync': '2026-12-11T10:15:00.000Z', // every 15 minutes
      'auto-tasks': '2026-12-11T10:15:00.000Z', // every 15 minutes
      'slot-lock-cleanup': '2026-12-11T10:10:00.000Z', // every 10 minutes
      'payouts-without-a-rate': '2026-12-11T10:10:00.000Z', // at 40 past, 09:40 to 20:40 IST (story 5.8)
      'closed-day-notices': '2026-12-11T10:03:00.000Z', // every 5 minutes, at 3, 8, … (parallel AWS story 5.12)
      'whatsapp-record': '2026-12-11T10:05:00.000Z', // every 5 minutes
      'booking-recovery': '2026-12-11T10:05:00.000Z', // every 5 minutes
      'booking-sweeper': '2026-12-11T10:02:00.000Z', // every 2 minutes
      'analytics-outbox': '2026-12-11T10:01:00.000Z', // every minute
      'assessment-reports': '2026-12-11T10:01:00.000Z', // every minute (story 5.1)
      'therapist-sheets': '2026-12-11T10:55:00.000Z', // 16:25 IST, at 25 past the IST hour (story 5.2)
      'listing-refresh': '2026-12-11T10:00:20.000Z', // every 20 seconds
      'client-erasure': '2026-12-11T10:00:45.000Z', // every 2 minutes (story 5.8)
      'file-repair': '2026-12-11T10:00:30.000Z', // every minute (parallel AWS story 3.1)
    });
  });

  it('runs no job at start', () => {
    expect(utc.ran).toBe(0);
    expect(ist.ran).toBe(0);
  });
});

describe('scheduling', () => {
  it('creates one Asia/Kolkata task per job, started, whose tick runs that job', async () => {
    const created = [];
    const fakeCron = {
      createTask: (expr, fn, opts) => {
        const t = { expr, fn, opts, started: false, stopped: false, start() { this.started = true; }, stop() { this.stopped = true; } };
        created.push(t);
        return t;
      },
    };
    const runner = { run: jest.fn(async () => ({ status: 'ok' })), idle: async () => ({ done: true, running: [] }) };
    const handlers = {};
    const { tasks, shutdown } = worker.startWorker({
      cron: fakeCron,
      lock: null,
      runner,
      log: silent,
      onSignal: (sig, fn) => { handlers[sig] = fn; },
      exit: jest.fn(),
    });
    expect(tasks).toHaveLength(JOBS.length);
    created.forEach((t, i) => {
      expect(t.expr).toBe(JOBS[i].schedule);
      expect(t.opts).toEqual({ timezone: TIMEZONE, name: JOBS[i].name });
      expect(t.started).toBe(true);
    });
    // At start only the daily booking report, for a night no worker was up (story 5.3).
    expect(runner.run.mock.calls.map(([j]) => j.name)).toEqual(['daily-availability', 'daily-booking-report']);
    await created[0].fn();
    expect(runner.run).toHaveBeenCalledWith(JOBS[0]);
    expect(Object.keys(handlers).sort()).toEqual(['SIGINT', 'SIGTERM']);
    expect(typeof shutdown).toBe('function');
  });
});

describe('SIGTERM', () => {
  // The gap was real: a stop between the line "Worker started" and the registration killed the process (GitHub, 26 December).
  it('is taken before anything can run and before the line that says the worker started', () => {
    const order = [];
    const runner = { run: (j) => { order.push(`run ${j.name}`); return Promise.resolve(); }, idle: async () => ({ done: true, running: [] }) };
    worker.startWorker({
      jobs: [{ name: 'missed', schedule: '* * * * *', atStart: true }], lock: null, runner, exit: jest.fn(),
      cron: { createTask: () => ({ start() { order.push('schedule'); }, stop() {} }) },
      log: { ...silent, info: ({ event }) => order.push(event) }, health: () => order.push('health'), onSignal: (sig) => order.push(sig),
    });
    expect(order).toEqual(['SIGTERM', 'SIGINT', 'schedule', 'worker.start', 'health', 'run missed']);
  });

  it('right after the start it stops every schedule, waits for the job that runs at the start, and gives the lock back', async () => {
    const handlers = {};
    const order = [];
    let finish;
    const lock = { end: async () => { order.push('lock'); } };
    const runner = createRunner({ log: silent });
    worker.startWorker({
      jobs: ['a', 'b'].map((name, i) => ({ name, schedule: '* * * * *', atStart: i === 0, handler: () => new Promise((r) => { finish = r; }), lockKey: [1, i], live: false, switch: null })),
      cron: { createTask: (e, f, { name }) => ({ start() {}, stop() { order.push(`stop ${name}`); } }) },
      lock, runner, log: silent, onSignal: (sig, fn) => { handlers[sig] = fn; }, exit: (code) => order.push(`exit ${code}`),
    });
    const stopping = handlers.SIGTERM();
    while (!finish) await new Promise((r) => { setImmediate(r); });
    expect(order).toEqual(['stop a', 'stop b']);
    finish();
    await stopping;
    expect(order).toEqual(['stop a', 'stop b', 'lock', 'exit 0']);
  });

  it('waits up to 25 seconds', () => {
    expect(worker.SHUTDOWN_GRACE_MS).toBe(25000);
  });

  const setup = (handler) => {
    const job = { name: 'slow-job', schedule: '* * * * *', handler, lockKey: [1, 2], live: false, switch: null };
    const runner = createRunner({ log: silent });
    const stops = [];
    const fakeCron = { createTask: () => ({ start() {}, stop() { stops.push(true); } }) };
    const handlers = {};
    const exit = jest.fn();
    worker.startWorker({ jobs: [job], cron: fakeCron, lock: null, runner, log: silent, onSignal: (sig, fn) => { handlers[sig] = fn; }, exit });
    return { job, runner, stops, handlers, exit };
  };

  it('stops every schedule, waits for the running job, then exits 0', async () => {
    let finish;
    const { job, runner, stops, handlers, exit } = setup(() => new Promise((r) => { finish = r; }));
    const run = runner.run(job);
    const stopping = handlers.SIGTERM();
    expect(stops).toEqual([true]);
    await new Promise((r) => setTimeout(r, 20));
    expect(exit).not.toHaveBeenCalled();
    finish();
    await run;
    await stopping;
    expect(exit).toHaveBeenCalledWith(0);
    expect(handlers.SIGTERM()).toBe(stopping); // a second signal changes nothing
  });

  it('gives up on a job still running after the grace period', async () => {
    const runner = createRunner({ log: silent });
    const job = { name: 'stuck-job', handler: () => new Promise(() => {}), lockKey: [1, 3] };
    runner.run(job);
    const warn = jest.fn();
    const waited = await worker.stopWorker({ tasks: [], runner, graceMs: 30, log: { ...silent, warn } });
    expect(waited).toEqual({ done: false, running: ['stuck-job'] });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

it('the settings check is the API one, plus DATABASE_URL', () => {
  const api = require('../config/env').check();
  expect(worker.workerProblems().filter((p) => p.name !== 'DATABASE_URL')).toEqual(api.filter((p) => p.name !== 'DATABASE_URL'));
});

it('closes the lock connection when it stops', async () => {
  const lock = { end: jest.fn(async () => {}) };
  await worker.stopWorker({ tasks: [], runner: createRunner({ log: silent }), lock, log: silent });
  expect(lock.end).toHaveBeenCalledTimes(1);
});
