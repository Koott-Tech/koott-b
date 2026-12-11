/**
 * Runs one registry job once (story 13.4b; AD-19): the scheduled runs of `node worker.js` and
 * its `--run <name>` both go through here.
 *
 *   const runner = createRunner({ lock });
 *   await runner.run(job)     // { status: 'ok' | 'skipped' | 'failed', reason?, result?, error? }
 *   await runner.idle(25000)  // waits for running jobs: { done, running: [names] }
 *
 * A run is skipped, with one log line, when the same job is still running in this process
 * or another process holds its lock (jobs/lock.js). A handler that throws, or returns
 * { success: false }, is a failed run: logged and reported through utils/observability; the
 * lock is released either way. Log lines name the job only, never what it worked on.
 */
const logger = require('../utils/logger');
const { captureException } = require('../utils/observability');

function createRunner({ lock = null, log = logger } = {}) {
  const running = new Map();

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
        captureException(err, { job: job.name });
        return { status: 'skipped', reason: 'lock-error' };
      }
      if (!acquired) return skip(job, 'locked', `Job ${job.name} skipped: another worker is running it`);
    }

    const started = Date.now();
    try {
      const result = await job.handler();
      if (result && result.success === false) {
        log.warn({ job: job.name, event: 'job.failed', ms: Date.now() - started }, `Job ${job.name} reported a failure`);
        return { status: 'failed', result };
      }
      log.info({ job: job.name, event: 'job.done', ms: Date.now() - started }, `Job ${job.name} done`);
      return { status: 'ok', result };
    } catch (err) {
      log.error({ job: job.name, event: 'job.failed', ms: Date.now() - started, err }, `Job ${job.name} failed`);
      captureException(err, { job: job.name });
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

module.exports = { createRunner };
