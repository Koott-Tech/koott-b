/**
 * koott-b's job worker (story 13.4b; AD-19): the one process that runs scheduled jobs. The API
 * (`node server.js`) starts none.
 *
 *   node worker.js              schedules every job in jobs/registry.js, in Asia/Kolkata
 *                               whatever the server's TZ; at start it runs only
 *                               the jobs marked atStart (for a night that was missed)
 *   node worker.js --run <name> runs that one job once, under its lock and the live-jobs
 *                               rule. When a worker is running it just now, it waits for that
 *                               first. Exits 0 when its work is done, or the job is switched off
 *                               here or held back by the shut jobs door of the switch (one line
 *                               says so); 1 when it failed, could not reach Postgres for its lock, was stopped or not finished within 10
 *                               minutes, or the name is unknown (the known names are listed)
 *
 * Live jobs (all but listing-refresh: they write data or message people) run only with LIVE_JOBS=on;
 * off by default, as on a laptop and in CI (jobs/runner.js), and only while the jobs door of the
 * switch is open (scripts/switch/doors.js; without its row it is).
 *
 * Each run holds a Postgres advisory lock on the job's key over the worker's own connection
 * from DATABASE_URL (jobs/lock.js), so a second worker, or a --run of the same job, skips it.
 *
 * On SIGTERM (or SIGINT) it schedules nothing more, waits up to 25 seconds for a running job
 * and for what that job left running (utils/shutdown.js), then exits 0. Its container health
 * check is `node scripts/healthcheck.js worker` (jobs/scheduleHealth.js).
 *
 * One worker runs per environment: a second pm2 process on the demo, a second service on AWS
 * (E17).
 */
const path = require('path');
// Same .env as the API, read first so every module sees it.
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const env = require('./config/env');
const logger = require('./utils/logger');
const observability = require('./utils/observability');
const { JOBS, TIMEZONE, byName } = require('./jobs/registry');
const { createRunner } = require('./jobs/runner');
const { createPgLock } = require('./jobs/lock');
const { serveScheduleHealth } = require('./jobs/scheduleHealth');
const { exitWhenIdle, askToStop, stopAsked, SHUTDOWN_GRACE_MS } = require('./utils/shutdown');

/** How long a stopping worker waits for Postgres to close the lock connection. */
const LOCK_END_MS = 2 * 1000;

/** How long `--run` may take, from its start to the end of all it began. */
const RUN_LIMIT_MS = 10 * 60 * 1000;

/** How often `--run` looks whether the worker that has the job is done with it. */
const LOCK_AGAIN_MS = 3 * 1000;

/**
 * Problems with the settings, for the worker (names and reasons only, never a value): the
 * API's, plus DATABASE_URL, which the worker needs for its job locks.
 */
function workerProblems() {
  const problems = env.check();
  if (!env.DATABASE_URL && !problems.some((p) => p.name === 'DATABASE_URL')) {
    problems.push({ name: 'DATABASE_URL', problem: 'required by the worker (job locks), not set' });
  }
  return problems;
}

/** The job lock on the worker's own Postgres connection (jobs/lock.js; AD-15). */
const defaultLock = (options) => createPgLock({ connectionString: env.DATABASE_URL, ...options });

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

/** Stops every schedule, waits up to graceMs for running jobs, then closes the lock connection. */
async function stopWorker({ tasks, runner, lock = null, graceMs = SHUTDOWN_GRACE_MS, log = logger }) {
  await Promise.all(tasks.map((t) => t.stop()));
  const waited = await runner.idle(graceMs);
  if (!waited.done) log.warn({ event: 'worker.stop', running: waited.running }, `Worker stopping with ${waited.running.length} job(s) still running`);
  if (lock) {
    // A database that does not answer must not hold the exit; the lock ends with the process.
    let timer;
    await Promise.race([lock.end(), new Promise((resolve) => { timer = setTimeout(resolve, LOCK_END_MS); })]);
    clearTimeout(timer);
  }
  return waited;
}

/** `node worker.js`: schedule every job and keep running until SIGTERM / SIGINT. */
function startWorker({ jobs = JOBS, cron = require('node-cron'), lock = defaultLock(), runner = createRunner({ lock }), log = logger, onSignal = process.on.bind(process), health = null, exit = null } = {}) {
  const tasks = [];
  let stopping = null;
  const shutdown = (signal) => {
    if (stopping) return stopping;
    askToStop();
    const limit = Date.now() + SHUTDOWN_GRACE_MS;
    const leave = exit || ((code) => exitWhenIdle({ code, limitMs: Math.max(0, limit - Date.now()), log }));
    log.info({ event: 'worker.stop', signal }, `Worker stopping (${signal})`);
    stopping = stopWorker({ tasks, runner, lock, log }).then(() => leave(0));
    return stopping;
  };
  // Before anything can run and before the line that says so: without them a signal kills the process at
  // once. Node hands a signal over only after this function has returned, so shutdown() finds every task.
  onSignal('SIGTERM', () => shutdown('SIGTERM'));
  onSignal('SIGINT', () => shutdown('SIGINT'));

  tasks.push(...scheduleJobs({ jobs, runner, cron }));
  log.info({ event: 'worker.start', jobs: jobs.map((j) => j.name), timezone: TIMEZONE }, `Worker started: ${jobs.length} jobs scheduled in ${TIMEZONE}`);

  if (health) health(tasks);
  // A run missed while no worker was up (jobs/registry.js, atStart). run() never throws.
  jobs.filter((j) => j.atStart).forEach((j) => { runner.run(j); });
  return { tasks, runner, shutdown };
}

/** The job name after --run (`--run name` or `--run=name`), '' when --run has none, null without --run. */
function runArg(argv) {
  const i = argv.findIndex((a) => a === '--run' || a.startsWith('--run='));
  if (i < 0) return null;
  if (argv[i].startsWith('--run=')) return argv[i].slice('--run='.length);
  return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
}

/** `node worker.js --run <name>`: the exit code, once the job itself has returned. */
async function runOnce(name, { againMs = LOCK_AGAIN_MS, limitMs = RUN_LIMIT_MS, jobs = JOBS, lock = defaultLock(), runner = createRunner({ lock }), log = logger } = {}) {
  const job = jobs.find((j) => j.name === name);
  if (!job) {
    const known = jobs.map((j) => j.name);
    log.error({ event: 'worker.run', known }, `No job named "${name}". Known jobs: ${known.join(', ')}`);
    return 1;
  }
  const until = Date.now() + limitMs;
  try {
    let res = await runner.run(job);
    while (res.reason === 'locked' && Date.now() + againMs < until && !stopAsked()) {
      await new Promise((r) => { setTimeout(r, againMs); });
      res = await runner.run(job);
    }
    return res.status === 'failed' || ['locked', 'lock-error', 'door-unread'].includes(res.reason) ? 1 : 0;
  } finally {
    if (lock) await lock.end();
  }
}

function settingsOk() {
  const problems = workerProblems();
  if (!problems.length) return true;
  logger.cannotStart({ settings: problems.map((p) => p.name) }, env.describe(problems).replace('koott-b cannot start', 'koott-b worker cannot start'));
  return false;
}

async function main(argv = process.argv.slice(2), exit = (code) => process.exit(code)) {
  const name = runArg(argv);
  // An unknown name is answered before the settings are read, so it needs no database.
  if (name !== null && !byName(name)) return exit(await runOnce(name, { lock: null }));
  if (!settingsOk()) return exit(1);
  logger.installConsoleBridge();
  require('./utils/mailServer').warnIfUnverified();
  process.on('unhandledRejection', observability.handleUnhandledRejection);
  if (name !== null) {
    let code = 1; // until the job says otherwise
    const lock = defaultLock({ untilExit: true });
    const end = (limitMs) => exitWhenIdle({ code: () => code, limitCode: 1, limitMs, last: lock.done });
    end(RUN_LIMIT_MS);
    let stopping = false;
    ['SIGTERM', 'SIGINT'].forEach((signal) => process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      logger.info({ event: 'worker.stop', signal }, `Job run stopping (${signal})`);
      askToStop();
      end(SHUTDOWN_GRACE_MS);
    }));
    code = await runOnce(name, { lock });
    return undefined;
  }
  process.on('uncaughtException', (err) => observability.handleUncaughtException(err));
  require('./services/assessmentReportService').reportSetup();
  startWorker({ health: serveScheduleHealth });
  return undefined;
}

if (require.main === module) main();

module.exports = { SHUTDOWN_GRACE_MS, workerProblems, scheduleJobs, stopWorker, startWorker, runArg, runOnce, main };
