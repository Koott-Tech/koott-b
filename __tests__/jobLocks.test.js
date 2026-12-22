/**
 * Story 13.4b, requirement 4 (AD-15, AD-19; production fix 5637cd9's lock half): one runner
 * at a time. Each run takes pg_try_advisory_lock on the job's key over the worker's own `pg`
 * connection from DATABASE_URL, holds it for the run and releases it on that same connection,
 * even when the handler throws; a second worker (or a --run) skips with one log line. No job
 * lock goes through Supabase rpc.
 *
 * `pg` is mocked: FakeClient below plays a Postgres server's advisory locks (session locks,
 * re-entrant per connection, freed when the connection ends).
 */
const path = require('path');

// ── a fake Postgres: one lock table shared by every connection ──────────────────────────────
const server = { locks: new Map(), connections: 0, queries: [] };
let nextId = 1;
class FakeClient {
  constructor(opts) {
    this.opts = opts;
    this.id = nextId++;
    this.handlers = {};
    this.ended = false;
  }
  on(ev, fn) { this.handlers[ev] = fn; return this; }
  async connect() {
    if (server.down) throw new Error('connect ECONNREFUSED 127.0.0.1:54322');
    server.connections += 1;
  }
  async query(sql, params) {
    if (this.ended) throw new Error('Client was closed and is not queryable');
    server.queries.push({ client: this.id, sql, params });
    const key = params.join(':');
    const held = server.locks.get(key);
    if (/pg_try_advisory_lock/.test(sql)) {
      if (held && held.client !== this.id) return { rows: [{ locked: false }] };
      server.locks.set(key, { client: this.id, count: (held ? held.count : 0) + 1 });
      return { rows: [{ locked: true }] };
    }
    if (/pg_advisory_unlock/.test(sql)) {
      if (!held || held.client !== this.id) return { rows: [{ released: false }] };
      if (held.count > 1) held.count -= 1; else server.locks.delete(key);
      return { rows: [{ released: true }] };
    }
    throw new Error(`unexpected query ${sql}`);
  }
  async end() {
    this.ended = true;
    [...server.locks.entries()].forEach(([k, v]) => { if (v.client === this.id) server.locks.delete(k); });
  }
  /** The server closes this connection (a restart, a network cut). */
  kill() {
    this.end();
    if (this.handlers.error) this.handlers.error(new Error('terminating connection due to administrator command'));
  }
}
jest.mock('pg', () => ({ Client: jest.fn((opts) => new (global.__FakePgClient)(opts)) }));
global.__FakePgClient = FakeClient;

jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const { createPgLock } = require('../jobs/lock');
const { createRunner } = require('../jobs/runner');
const { byName } = require('../jobs/registry');
const { runtimeFiles, read } = require('./support/envTestKit.cjs');

const URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const quietLog = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });
const makeWorker = () => {
  const log = quietLog();
  const lock = createPgLock({ connectionString: URL, log });
  return { lock, log, runner: createRunner({ lock, log }) };
};
const job = (handler, name = 'booking-recovery') => ({ name, handler, lockKey: byName('booking-recovery').lockKey, live: true, switch: null });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

// Every job here is live: these runs are on a deployed worker.
beforeAll(() => { process.env.LIVE_JOBS = 'on'; });
afterAll(() => { delete process.env.LIVE_JOBS; });

beforeEach(() => {
  server.locks.clear();
  server.connections = 0;
  server.queries.length = 0;
  server.down = false;
});

it('connects with DATABASE_URL through pg itself (pg mocked)', async () => {
  const { Client } = require('pg');
  const lock = createPgLock({ connectionString: URL, log: quietLog() });
  await lock.acquire([1, 2]);
  expect(Client).toHaveBeenCalledWith(expect.objectContaining({ connectionString: URL }));
  await lock.end();
});

it('a second worker skips the job while the first holds its lock, with one log line', async () => {
  const a = makeWorker();
  const b = makeWorker();
  const gate = deferred();
  const handlerA = jest.fn(() => gate.promise);
  const handlerB = jest.fn();

  const runA = a.runner.run(job(handlerA));
  await new Promise((r) => setImmediate(r));
  expect(handlerA).toHaveBeenCalledTimes(1);

  const resB = await b.runner.run(job(handlerB));
  expect(resB).toEqual({ status: 'skipped', reason: 'locked' });
  expect(handlerB).not.toHaveBeenCalled();
  expect(b.log.info).toHaveBeenCalledTimes(1);
  expect(b.log.info.mock.calls[0][1]).toMatch(/booking-recovery skipped: another worker/);

  gate.resolve({ success: true });
  expect(await runA).toMatchObject({ status: 'ok' });
  expect(server.locks.size).toBe(0);

  // Free again: the next tick on the second worker runs it.
  expect(await b.runner.run(job(handlerB))).toMatchObject({ status: 'ok' });
  expect(handlerB).toHaveBeenCalledTimes(1);
  await a.lock.end();
  await b.lock.end();
});

it('takes and releases the lock on the same connection, the job\'s own key', async () => {
  const a = makeWorker();
  await a.runner.run(job(async () => {
    expect(server.locks.size).toBe(1);
  }));
  const [take, give] = server.queries;
  expect(take.sql).toMatch(/pg_try_advisory_lock\(\$1::int, \$2::int\)/);
  expect(give.sql).toMatch(/pg_advisory_unlock\(\$1::int, \$2::int\)/);
  expect(take.params).toEqual([...byName('booking-recovery').lockKey]);
  expect(give.params).toEqual(take.params);
  expect(give.client).toBe(take.client);
  expect(server.connections).toBe(1);
  await a.runner.run(job(async () => {}));
  expect(server.connections).toBe(1); // one dedicated connection, kept
  await a.lock.end();
});

it('releases the lock when the handler throws, and reports the run failed', async () => {
  const a = makeWorker();
  const res = await a.runner.run(job(() => { throw new Error('boom'); }));
  expect(res.status).toBe('failed');
  expect(server.locks.size).toBe(0);
  expect(a.log.error).toHaveBeenCalledTimes(1);
  await a.lock.end();
});

it('a job still running in this worker is skipped before any lock is asked for', async () => {
  const a = makeWorker();
  const gate = deferred();
  const first = a.runner.run(job(() => gate.promise));
  const second = await a.runner.run(job(jest.fn()));
  expect(second).toEqual({ status: 'skipped', reason: 'running' });
  gate.resolve();
  await first;
  expect(server.queries.filter((q) => /try_advisory/.test(q.sql))).toHaveLength(1);
  await a.lock.end();
});

it('skips (never runs unlocked) when the database cannot be reached', async () => {
  server.down = true;
  const a = makeWorker();
  const handler = jest.fn();
  expect(await a.runner.run(job(handler))).toEqual({ status: 'skipped', reason: 'lock-error' });
  expect(handler).not.toHaveBeenCalled();
});

it('after the connection drops, the next run opens a new one', async () => {
  const a = makeWorker();
  await a.runner.run(job(async () => {}));
  const first = server.queries[0].client;
  const { Client } = require('pg');
  const live = Client.mock.results[Client.mock.results.length - 1].value;
  live.kill();
  expect(await a.runner.run(job(async () => {}))).toMatchObject({ status: 'ok' });
  expect(server.queries[server.queries.length - 1].client).not.toBe(first);
  await a.lock.end();
});

it('a lock whose connection dropped mid-run is gone with it; the release does not throw', async () => {
  const a = makeWorker();
  const { Client } = require('pg');
  const res = await a.runner.run(job(async () => {
    Client.mock.results[Client.mock.results.length - 1].value.kill();
  }));
  expect(res).toMatchObject({ status: 'ok' });
  expect(server.locks.size).toBe(0);
});

it('the recovery job takes no lock through Supabase rpc', async () => {
  const supabase = require('../config/supabase');
  const rpc = jest.spyOn(supabase.supabaseAdmin, 'rpc');
  const a = makeWorker();
  const res = await a.runner.run(byName('booking-recovery'));
  expect(res.status).toBe('ok');
  expect(rpc).not.toHaveBeenCalled();
  expect(server.queries.map((q) => q.sql.match(/pg_\w+/)[0])).toEqual(['pg_try_advisory_lock', 'pg_advisory_unlock']);
  await a.lock.end();
});

it('no runtime file takes an advisory lock through rpc', () => {
  const hits = runtimeFiles().filter((rel) => /rpc\(\s*['"]pg_(try_)?advisory/.test(read(rel)));
  expect(hits).toEqual([]);
});

it('the worker will not start without DATABASE_URL', () => {
  const env = require('../config/env');
  const before = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const names = require('../worker').workerProblems().map((p) => p.name);
    expect(names).toContain('DATABASE_URL');
    process.env.DATABASE_URL = URL;
    expect(require('../worker').workerProblems().map((p) => p.name)).not.toContain('DATABASE_URL');
  } finally {
    if (before === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = before;
  }
  expect(env.SETTINGS.find((s) => s.name === 'DATABASE_URL').secret).toBe(true);
  expect(path.basename(require.resolve('../worker'))).toBe('worker.js');
});

it('--run (untilExit): after release and end the lock is still held, and does not keep the process alive', async () => {
  const lock = createPgLock({ connectionString: URL, untilExit: true, log: quietLog() });
  const unref = jest.fn();
  FakeClient.prototype.unref = unref;
  expect(await lock.acquire([1, 2])).toBe(true);
  expect(await lock.release([1, 2])).toBe(true);
  await lock.end();
  expect(unref).toHaveBeenCalledTimes(1);
  expect(await createPgLock({ connectionString: URL, log: quietLog() }).acquire([1, 2])).toBe(false);
});
