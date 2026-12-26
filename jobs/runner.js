/**
 * Runs one registry job once (story 13.4b; AD-19): the scheduled runs of `node worker.js` and
 * its `--run <name>` both go through here.
 *
 *   const runner = createRunner({ lock });
 *   await runner.run(job)     // { status: 'ok' | 'skipped' | 'failed', reason?, result?, error? }
 *   await runner.idle(25000)  // waits for running jobs: { done, running: [names] }
 *
 * A run is skipped, with one log line, when
 *   - the job is live and LIVE_JOBS is not on, or its own older switch (BOOKING_SWEEPER,
 *     AUTO_TASKS, ANALYTICS_OUTBOX_ENABLED, SHEET_WRITING) is off: nothing is written or sent, and no lock
 *     or database connection is asked for (offReason, below);
 *   - the same job is still running in this process;
 *   - another process holds its lock (jobs/lock.js);
 *   - the job is live and the jobs door of the switch is shut, or cannot be read (migration 0087,
 *     scripts/switch/doors.js; no row or no migration: open). Asked under the job's lock, before
 *     every run, also at the worker's start and with --run.
 * A handler that returns { idle: true } found nothing to do: no line is logged.
 * A handler that throws, or returns { success: false }, is a failed run: logged and reported
 * through utils/observability; the lock is released either way. A job with `reportAfter` runs so
 * often that a lasting fault would be reported all day: it is reported once, at that many failures
 * in a row (a lock that cannot be taken is one), and again only after a run that worked. Log lines
 * name the job, a short `reason` when its handler gives one, and never what it worked on.
 */
const env = require('../config/env');
const logger = require('../utils/logger');
const { captureException } = require('../utils/observability');

/**
 * Why a job may not run here now, or null. Live jobs (they write data or message people) need
 * LIVE_JOBS=on (default off: a laptop and CI); a job's own older switch set to off keeps it off.
 */
function offReason(job) {
  if (job.live && env.LIVE_JOBS !== true) return 'live-jobs-off';
  if (job.switch && env[job.switch] === false) return 'switched-off';
  return null;
}

const OFF_MESSAGES = {
  'live-jobs-off': (job) => `Job ${job.name} skipped: live jobs are off here (LIVE_JOBS)`,
  'switched-off': (job) => `Job ${job.name} skipped: ${job.switch} is off`,
};

function createRunner({ lock = null, log = logger } = {}) {
  const running = new Map();
  const failures = new Map(); // job name -> failures in a row

  /** Counts a failure and reports it, or not yet. A handler that only answers { success: false } has no error. */
  const report = (job, err, reason) => {
    const n = (failures.get(job.name) || 0) + 1;
    failures.set(job.name, n);
    if (!job.reportAfter) {
      if (err) captureException(err, { job: job.name });
    } else if (n === job.reportAfter || job.reportAfter === 1) {
      captureException(err || new Error(`Job ${job.name} ${n > 1 ? 'keeps failing' : 'failed'}${reason ? `: ${reason}` : ''}`), { job: job.name, failures: n });
    }
  };

  const skip = (job, reason, msg) => {
    log.info({ job: job.name, event: 'job.skipped', reason }, msg);
    return { status: 'skipped', reason };
  };

  async function attempt(job) {
    if (lock) {
      let acquired;
      try {
        acquired = await lock.acquire(job.lockKey);
      } catch (err) {
        log.error({ job: job.name, event: 'job.skipped', reason: 'lock-error', err }, `Job ${job.name} skipped: its lock could not be taken`);
        report(job, err);
        return { status: 'skipped', reason: 'lock-error' };
      }
      if (!acquired) return skip(job, 'locked', `Job ${job.name} skipped: another worker is running it`);
    }

    const started = Date.now();
    try {
      if (job.live && lock && lock.door) {
        let door;
        try {
          door = await lock.door(job.name, job.lockKey);
        } catch (err) {
          log.error({ job: job.name, event: 'job.skipped', reason: 'door-unread', err }, `Job ${job.name} skipped: the jobs door could not be read. It is asked again at the job's next turn`);
          report(job, err);
          return { status: 'skipped', reason: 'door-unread' };
        }
        if (door === 'shut') return skip(job, 'door-shut', `Job ${job.name} skipped: the jobs door is shut (scripts/switch/doors.js)`);
      }
      const result = await job.handler();
      if (result && result.success === false) {
        const reason = typeof result.reason === 'string' ? result.reason : undefined;
        report(job, null, reason);
        log.warn({ job: job.name, event: 'job.failed', reason, failures: failures.get(job.name), ms: Date.now() - started }, `Job ${job.name} reported a failure${reason ? `: ${reason}` : ''}`);
        return { status: 'failed', result };
      }
      failures.delete(job.name);
      // Nothing to do is not worth a line: listing-refresh looks every 20 seconds.
      if (result && result.idle) return { status: 'ok', result };
      log.info({ job: job.name, event: 'job.done', ms: Date.now() - started }, `Job ${job.name} done`);
      return { status: 'ok', result };
    } catch (err) {
      log.error({ job: job.name, event: 'job.failed', ms: Date.now() - started, err }, `Job ${job.name} failed`);
      report(job, err);
      return { status: 'failed', error: err };
    } finally {
      if (lock) {
        try {
          await lock.release(job.lockKey);
        } catch (err) {
          log.error({ job: job.name, event: 'job.unlock-failed', err }, `Job ${job.name}: its lock could not be released`);
        }
      }
    }
  }

  async function run(job) {
    const off = offReason(job);
    if (off) return skip(job, off, OFF_MESSAGES[off](job));
    if (running.has(job.name)) return skip(job, 'running', `Job ${job.name} skipped: still running here`);
    const p = attempt(job);
    running.set(job.name, p);
    try {
      return await p;
    } finally {
      running.delete(job.name);
    }
  }

  /** Waits for the running jobs, at most timeoutMs. */
  async function idle(timeoutMs) {
    if (!running.size) return { done: true, running: [] };
    let timer;
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    const done = await Promise.race([Promise.allSettled([...running.values()]).then(() => true), timedOut]);
    clearTimeout(timer);
    return { done, running: [...running.keys()] };
  }

  return { run, idle, running: () => [...running.keys()] };
}

module.exports = { createRunner, offReason };
