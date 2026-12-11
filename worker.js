/**
 * koott-b's job worker (story 13.4b; AD-19): the one process that runs scheduled jobs. The API
 * (`node server.js`) starts none.
 *
 *   node worker.js              schedules every job in jobs/registry.js, in Asia/Kolkata
 *                               whatever the server's TZ; runs none at start
 *
 * On SIGTERM (or SIGINT) it schedules nothing more, waits up to 25 seconds for a running job,
 * then exits. One worker runs per environment: a second pm2 process on the demo, a second
 * service on AWS (E17).
 */
const path = require('path');
// Same .env as the API, read first so every module sees it.
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const env = require('./config/env');
const logger = require('./utils/logger');
const observability = require('./utils/observability');
const { JOBS, TIMEZONE } = require('./jobs/registry');
const { createRunner } = require('./jobs/runner');

/** How long a stopping worker waits for a running job (Consistency conventions: Shutdown). */
const SHUTDOWN_GRACE_MS = 25 * 1000;

/** Problems with the settings, for the worker (names and reasons only, never a value). */
function workerProblems() {
  return env.check();
}

/**
 * Schedules every job in Asia/Kolkata and starts the schedules. Runs nothing now.
 * Returns the node-cron tasks (task.getNextRun() is the next run's instant).
 */
function scheduleJobs({ jobs = JOBS, runner, cron = require('node-cron') }) {
  return jobs.map((job) => {
    const task = cron.createTask(job.schedule, () => runner.run(job), { timezone: TIMEZONE, name: job.name });
    task.start();
    return task;
  });
}

/** Stops every schedule, then waits up to graceMs for running jobs. */
async function stopWorker({ tasks, runner, graceMs = SHUTDOWN_GRACE_MS, log = logger }) {
  await Promise.all(tasks.map((t) => t.stop()));
  const waited = await runner.idle(graceMs);
  if (!waited.done) log.warn({ event: 'worker.stop', running: waited.running }, `Worker stopping with ${waited.running.length} job(s) still running`);
  return waited;
}

/** `node worker.js`: schedule every job and keep running until SIGTERM / SIGINT. */
function startWorker({ jobs = JOBS, cron = require('node-cron'), runner = createRunner(), log = logger, onSignal = process.once.bind(process), exit = (code) => process.exit(code) } = {}) {
  const tasks = scheduleJobs({ jobs, runner, cron });
  log.info({ event: 'worker.start', jobs: jobs.map((j) => j.name), timezone: TIMEZONE }, `Worker started: ${jobs.length} jobs scheduled in ${TIMEZONE}`);

  let stopping = null;
  const shutdown = (signal) => {
    if (stopping) return stopping;
    log.info({ event: 'worker.stop', signal }, `Worker stopping (${signal})`);
    stopping = stopWorker({ tasks, runner, log }).then(() => exit(0));
    return stopping;
  };
  onSignal('SIGTERM', () => shutdown('SIGTERM'));
  onSignal('SIGINT', () => shutdown('SIGINT'));
  return { tasks, runner, shutdown };
}

function main() {
  const problems = workerProblems();
  if (problems.length) {
    logger.fatal({ settings: problems.map((p) => p.name) }, env.describe(problems).replace('koott-b cannot start', 'koott-b worker cannot start'));
    process.exit(1);
  }
  logger.installConsoleBridge();
  process.on('unhandledRejection', observability.handleUnhandledRejection);
  process.on('uncaughtException', (err) => observability.handleUncaughtException(err));
  startWorker();
}

if (require.main === module) main();

module.exports = { SHUTDOWN_GRACE_MS, workerProblems, scheduleJobs, stopWorker, startWorker };
