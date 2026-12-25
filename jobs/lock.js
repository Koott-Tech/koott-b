/**
 * Job locks (story 13.4b; AD-15, AD-19): a Postgres session advisory lock per job, taken and
 * released on the worker's own `pg` connection from DATABASE_URL. Never through Supabase
 * `rpc`: PostgREST pools its connections, so an unlock could land on another connection than
 * the lock and strand it.
 *
 *   const lock = createPgLock({ connectionString: env.DATABASE_URL });
 *   await lock.acquire([space, key])   // true: ours until release; false: another holds it
 *   await lock.release([space, key])
 *   await lock.end()
 *
 * With `untilExit` (`node worker.js --run`), release() and end() keep the lock and the connection
 * until the process exits, without holding it open: work the job left running is still under the
 * lock, so a worker does not start the same work beside it.
 *
 * One connection, opened at the first acquire and kept. If it drops, Postgres frees every lock
 * it held; the next acquire opens a new one. A session lock is re-entrant on its own
 * connection, so the runner's in-process guard (jobs/runner.js) keeps one job from running
 * twice inside a worker; the lock keeps two workers (or a worker and a `--run`) apart.
 */
const logger = require('../utils/logger');

/** A Postgres that is frozen, or a network that swallows everything, is an error after this long. */
const ANSWER_MS = 10 * 1000;

function createPgLock({ connectionString, untilExit = false, Client = require('pg').Client, log = logger }) {
  let client = null;
  let connecting = null;

  const drop = (c) => {
    if (client === c) client = null;
    c.end().catch(() => {});
  };

  async function connection() {
    if (client) return client;
    if (connecting) return connecting;
    connecting = (async () => {
      const c = new Client({ connectionString, application_name: 'koott-worker', connectionTimeoutMillis: ANSWER_MS, query_timeout: ANSWER_MS });
      c.on('error', (err) => {
        log.error({ event: 'job.lock-connection', err }, 'Job lock connection lost; every lock it held is released');
        drop(c);
      });
      try {
        await c.connect();
      } catch (err) {
        c.end().catch(() => {});
        throw err;
      }
      client = c;
      return c;
    })();
    try {
      return await connecting;
    } finally {
      connecting = null;
    }
  }

  async function acquire([space, key]) {
    const c = await connection();
    try {
      const { rows } = await c.query('select pg_try_advisory_lock($1::int, $2::int) as locked', [space, key]);
      return rows[0] && rows[0].locked === true;
    } catch (err) {
      // It may have been given after all: closing the connection frees it.
      drop(c);
      throw err;
    }
  }

  async function release([space, key]) {
    const c = client;
    if (!c) return false; // the connection went, and its locks with it
    if (untilExit) return true;
    try {
      const { rows } = await c.query('select pg_advisory_unlock($1::int, $2::int) as released', [space, key]);
      return rows[0] && rows[0].released === true;
    } catch (err) {
      // Closing the connection frees the lock, so the job is never left locked.
      drop(c);
      throw err;
    }
  }

  async function end() {
    const c = client;
    if (untilExit) {
      if (c) c.unref();
      return;
    }
    client = null;
    if (c) await c.end().catch(() => {});
  }

  return { acquire, release, end };
}

module.exports = { createPgLock };
