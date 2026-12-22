#!/usr/bin/env node
/**
 * Container health check (story 1.2): exit 0 when healthy, 1 when not.
 *
 *   node scripts/healthcheck.js api      GET /health on this container's own port
 *   node scripts/healthcheck.js worker   the schedule loop (jobs/scheduleHealth.js)
 *
 * Neither asks the database: with it down for a minute, restarting every container only adds
 * a second outage. Set it in the task definition or compose file. The Dockerfile has no
 * HEALTHCHECK, because one image is the API, the worker and the migration task.
 */
const http = require('http');
const net = require('net');

const TIMEOUT_MS = 3000;
const done = (ok, why) => {
  console.log(ok ? 'healthy' : `unhealthy: ${why}`);
  process.exit(ok ? 0 : 1);
};
setTimeout(() => done(false, `no answer in ${TIMEOUT_MS} ms`), TIMEOUT_MS);

const checks = {
  api() {
    const { PORT } = require('../config/env');
    http.get({ host: '127.0.0.1', port: PORT, path: '/health', agent: false }, (res) => done(res.statusCode === 200, `status ${res.statusCode}`))
      .on('error', (err) => done(false, err.code));
  },
  worker() {
    let answer = '';
    net.connect({ path: require('../jobs/scheduleHealth').ADDRESS })
      .setEncoding('utf8')
      .on('data', (c) => { answer += c; })
      .on('end', () => done(answer === 'ok\n', answer.trim() || 'empty answer'))
      .on('error', (err) => done(false, err.code));
  },
};

const check = Object.hasOwn(checks, process.argv[2] || '') ? checks[process.argv[2]] : null;
if (check) check();
else done(false, 'say which: api or worker');
