/**
 * Job locks (story 13.4b; AD-15, AD-19): a Postgres session advisory lock per job, taken and
 * released on the worker's own `pg` connection from DATABASE_URL. Never through Supabase
 * `rpc`: PostgREST pools its connections, so an unlock could land on another connection than
 * the lock and strand it.
 *
 *   const lock = createPgLock({ connectionString: env.DATABASE_URL });
 *   await lock.acquire([space, key])   // true: ours until release; false: another holds it
 *   await lock.door(name, [space, key])   // 'none' | 'open' | 'shut': the jobs door of the switch (0087)
 *   await lock.release([space, key])
 *   await lock.end()
 *   await lock.done()              // --run, at its very end: none of its work goes on
 *
 * With `untilExit` (`node worker.js --run`), release() and end() keep the lock and the connection
 * until the process exits, without holding it open: work the job left running is still under the
 * lock, so a worker does not start the same work beside it.
 *
 * One connection, opened at the first acquire and kept. If it drops, Postgres frees every lock
 * it held; the next acquire opens a new one. A session lock is re-entrant on its own
 * connection, so the runner's in-process guard (jobs/runner.js) keeps one job from running
 * twice inside a worker; the lock keeps two workers (or a worker and a `--run`) apart.
 *
 * A job whose connection was lost runs on without its lock. So while the row of the switch is there, a
 * worker also writes down which jobs it runs (switch_door_programs), in the same step that lets a job
 * begin, again every BEAT_MS on whatever connection there is, and once more when it has ended. Nothing
 * of this changes who may run a job; `doors.js status` reads it. With both doors open a line that cannot be
 * written is logged, and the job runs.
 */
const { randomUUID } = require('crypto');
const logger = require('../utils/logger');

/** A Postgres that is frozen, or a network that swallows everything, is an error after this long. */
const ANSWER_MS = 10 * 1000;
const BEAT_MS = 5 * 1000;
/** An end does not wait longer than this for its line: a beat takes it away later, or a person does. */
const TELL_MS = 3 * 1000;

function createPgLock({ connectionString, untilExit = false, Client = require('pg').Client, log = logger, beatMs = BEAT_MS, tellMs = TELL_MS }) {
  let client = null;
  let connecting = null;
  const program = randomUUID();
  const locks = new Map(); // key -> the connection that holds it
  const runs = new Map(); // key -> the name of the job that the door let in
  let written = false; // a line of ours may stand in the database
  let ended = false; // --run: its job returned, and what it left may go on
  let closed = false;
  let beat = null;
  let telling = null; // one at a time: a database that does not answer must not collect them
  let named = false;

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
      const locked = rows[0] && rows[0].locked === true;
      if (locked) locks.set(String(key), c);
      return locked;
    } catch (err) {
      // It may have been given after all: closing the connection frees it.
      drop(c);
      throw err;
    }
  }

  /** Says which jobs run here. Not said is said again at the next beat. */
  async function tellOnce() {
    try {
      const c = await connection();
      if (closed) { drop(c); return; }
      if (ended) c.unref(); // the work left by --run is not held up by it
      const jobs = [...runs.values()];
      const { rows } = await c.query('select public.switch_doors_worker($1::uuid, $2::text[]) as written', [program, jobs]);
      written = jobs.length > 0 && rows[0]?.written === true;
      if (written) keepTelling();
    } catch (err) {
      if (err.code === '42883') written = false; // migration 0087 has not run here
      else log.warn({ event: 'job.line', code: err.code }, 'Which jobs run here could not be written down; it is tried again');
    }
  }
  function tell() {
    if (!telling) telling = tellOnce().finally(() => { telling = null; });
    return telling;
  }
  /** What is true now, also when an older line is still on its way; not for longer than tellMs. */
  async function tellNow() {
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, tellMs); });
    await Promise.race([limit, (telling || Promise.resolve()).then(tell)]);
    clearTimeout(timer);
  }
  function keepTelling() {
    if (beat || closed) return;
    beat = setInterval(() => {
      if (runs.size || written) { tell(); return; }
      clearInterval(beat);
      beat = null;
    }, beatMs);
    beat.unref();
  }

  /**
   * Asked while the job's lock is held, on the same connection. So once the door is shut, a job that
   * still runs is seen by its lock in pg_locks, and one that takes its lock later is told 'shut'
   * (scripts/switch/doors.js). Throws when it cannot be read.
   */
  async function door(name, [, key]) {
    const c = client;
    if (!c || locks.get(String(key)) !== c) throw new Error('the connection of the job lock was lost'); // and the lock with it: no new one here
    runs.set(String(key), name);
    keepTelling();
    try {
      const { rows } = await c.query('select public.switch_doors_job($1::text, $2::uuid, $3::text[]) as door', [name, program, [...runs.values()]]);
      const answer = rows[0] && rows[0].door;
      if (!['none', 'open', 'open-unwritten', 'shut'].includes(answer)) throw new Error('the answer about the jobs door is not one');
      if (answer === 'open-unwritten') {
        log.warn({ event: 'job.line', job: name }, `Job ${name} runs, but that it does could not be written down (switch_door_programs)`);
        return 'open';
      }
      if (answer === 'open') {
        written = true;
        if (!named) log.info({ event: 'job.program', program }, 'The name of this worker in doors.js status');
        named = true;
      }
      if (answer === 'shut') runs.delete(String(key));
      return answer;
    } catch (err) {
      if (err.code === '42883') return 'none'; // migration 0087 has not run here
      runs.delete(String(key));
      written = true; // it may have been written after all
      throw err;
    }
  }

  async function release([space, key]) {
    if (untilExit) return Boolean(client);
    // The line first: until it is gone the lock still says that the job runs.
    runs.delete(String(key));
    if (written && client) await tellNow();
    const c = client;
    const held = locks.get(String(key)) === c;
    locks.delete(String(key));
    if (!c || !held) return false; // the connection went, and its locks with it
    try {
      const { rows } = await c.query('select pg_advisory_unlock($1::int, $2::int) as released', [space, key]);
      return rows[0] && rows[0].released === true;
    } catch (err) {
      // Closing the connection frees the lock, so the job is never left locked.
      drop(c);
      throw err;
    }
  }

  /** The end of --run, when nothing it began goes on: its line goes, or `status` would wait for it. */
  async function done() {
    clearInterval(beat);
    closed = false;
    runs.clear();
    if (!written && !telling) return;
    ended = false;
    if (client) client.ref();
    await tellNow();
  }

  async function end() {
    const c = client;
    if (untilExit) {
      ended = true;
      if (c) c.unref();
      return;
    }
    closed = true;
    clearInterval(beat); // a job that still runs: its line stays
    client = null;
    if (c) await c.end().catch(() => {});
  }

  return { acquire, door, release, end, done };
}

module.exports = { createPgLock };
