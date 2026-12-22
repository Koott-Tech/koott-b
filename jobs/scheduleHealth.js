/**
 * Is the worker's schedule loop alive? (story 1.2). The worker has no port, so its container
 * health check (`node scripts/healthcheck.js worker`) asks here.
 *
 * Every job has a next due time, moved on each time node-cron starts it or reports a missed
 * run. The loop is alive while no job is more than LATE_MS past due. A job that fails, is
 * skipped, or cannot reach the database still counts as started: restarting the worker would
 * not help it. A blocked process does not answer at all, which the check reads as unhealthy.
 *
 * The answer is given on a Linux abstract socket: a name inside the container's own network
 * namespace, with no file (the disk is read-only) and no port. Elsewhere (a Mac) nothing is
 * served, and the worker runs as before.
 */
const net = require('net');
const logger = require('../utils/logger');

const ADDRESS = '\0koott-worker-health';
const LATE_MS = 3 * 60 * 1000;

function createScheduleHealth({ tasks, now = Date.now, lateMs = LATE_MS, log = logger }) {
  const due = new Map();
  tasks.forEach((task) => {
    const next = () => {
      const at = task.getNextRun();
      if (at) due.set(task.name, at.getTime());
    };
    next();
    task.on('execution:started', next);
    // Listening replaces node-cron's own warning line, so say it here.
    task.on('execution:missed', () => {
      next();
      log.warn({ job: task.name, event: 'job.missed' }, `Job ${task.name} missed a run: the process was busy or paused`);
    });
  });
  return { late: () => [...due].filter(([, at]) => now() - at > lateMs).map(([name]) => name) };
}

/** Answers "ok" or "late <jobs>" to each connection. Never keeps the process alive or stops it. */
function serveScheduleHealth(tasks, { address = ADDRESS, platform = process.platform, log = logger } = {}) {
  if (platform !== 'linux') return null;
  const health = createScheduleHealth({ tasks, log });
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    const late = health.late();
    socket.end(late.length ? `late ${late.join(',')}\n` : 'ok\n');
  });
  server.on('error', (err) => log.warn({ event: 'worker.health', err }, 'Worker health check not served; jobs run as usual'));
  server.listen(address);
  server.unref();
  return server;
}

module.exports = { createScheduleHealth, serveScheduleHealth, ADDRESS, LATE_MS };
