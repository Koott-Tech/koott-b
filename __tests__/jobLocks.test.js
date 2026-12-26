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
const server = { locks: new Map(), connections: 0, queries: [], door: 'none' }; // door: migration 0087
let nextId = 1;
class FakeClient {
  static all = [];

  constructor(opts) {
    FakeClient.all.push(this);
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
    if (/switch_doors_worker/.test(sql)) return server.line ? server.line() : { rows: [{ written: true }] };
    if (/switch_doors_job/.test(sql)) {
      if (typeof server.door === 'function') return server.door(this);
      return { rows: [{ door: server.door }] };
    }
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
  ref() {}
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
  server.door = 'none';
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
  const [take, give] = server.queries.filter((q) => /advisory/.test(q.sql));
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
  expect(server.queries.map((q) => q.sql.match(/pg_\w+|switch_doors_job/)[0])).toEqual(['pg_try_advisory_lock', 'switch_doors_job', 'pg_advisory_unlock']);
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

describe('the jobs door of the switch (story 2.3)', () => {
  const ran = async (door, more = {}) => {
    server.door = door;
    server.queries.length = 0;
    const w = makeWorker();
    const handler = jest.fn();
    const result = await w.runner.run({ ...job(handler), ...more });
    const { queries } = server;
    await w.lock.end();
    return { result, runs: handler.mock.calls.length, asked: queries.filter((q) => /switch_doors_job/.test(q.sql)), queries, log: w.log };
  };

  it('is asked before every run, under the lock and on its connection, by the job\'s name', async () => {
    const { runs, asked, queries } = await ran('open');
    expect(runs).toBe(1);
    expect(asked).toHaveLength(1);
    expect(asked[0].params).toEqual(['booking-recovery', expect.any(String), ['booking-recovery']]);
    expect(queries.map((q) => /try_advisory|doors_job|doors_worker|unlock/.exec(q.sql)[0])).toEqual(['try_advisory', 'doors_job', 'doors_worker', 'unlock']);
    expect(new Set(queries.map((q) => q.client)).size).toBe(1);
  });

  it('shut: the job does not run, one line says why, and its lock is free again', async () => {
    const { result, runs, log } = await ran('shut');
    expect([result, runs, server.locks.size]).toEqual([{ status: 'skipped', reason: 'door-shut' }, 0, 0]);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('cannot be read, or the lock went while it was asked: the job is held back', async () => {
    const lost = (client) => { client.kill(); throw new Error('terminated'); };
    for (const door of [() => { throw new Error('no answer'); }, () => ({ rows: [{}] }), () => { throw Object.assign(new Error('denied'), { code: '42501' }); }, lost]) {
      const { result, runs } = await ran(door);
      expect([result, runs, server.locks.size]).toEqual([{ status: 'skipped', reason: 'door-unread' }, 0, 0]);
    }
    const w = makeWorker();
    await expect(w.lock.door('x', [1, 2])).rejects.toThrow('lost'); // never on a new connection, without the lock
  });

  it('a job whose connection was lost still says that it runs, on a new one, and says when it has ended', async () => {
    server.door = 'open';
    server.queries.length = 0;
    const lock = createPgLock({ connectionString: URL, log: quietLog(), beatMs: 10 });
    const said = () => server.queries.filter((q) => /switch_doors_worker/.test(q.sql)).map((q) => q.params[1]);
    await lock.acquire([7, 8]);
    const [first] = server.queries;
    const cut = () => FakeClient.all.forEach((c) => { if (!c.ended) c.kill(); });
    await lock.door('refund-check', [7, 8]);
    cut();
    await new Promise((r) => { setTimeout(r, 60); });
    expect(said().length).toBeGreaterThan(1);
    expect(new Set(said().map(String))).toEqual(new Set(['refund-check']));
    expect(server.queries.at(-1).client).not.toBe(first.client);
    // Another job may not go by that new connection when it took its lock on the lost one.
    await expect(lock.door('refund-check', [7, 8])).rejects.toThrow('lost');
    expect(await lock.release([7, 8])).toBe(false);
    expect(said().at(-1)).toEqual([]);
    await lock.end();
  });

  it('--run says that nothing runs only at the very end', async () => {
    server.door = 'open';
    server.queries.length = 0;
    const lock = createPgLock({ connectionString: URL, log: quietLog(), untilExit: true });
    const said = () => server.queries.filter((q) => /switch_doors_worker/.test(q.sql)).map((q) => q.params[1]);
    await lock.acquire([7, 9]);
    await lock.door('refund-check', [7, 9]);
    await lock.release([7, 9]);
    await lock.end();
    expect(said()).toEqual([]);
    await lock.done();
    expect(said()).toEqual([[]]);
  });

  it('both doors open and the line cannot be written: the job runs, and the log says so', async () => {
    const { runs, result, log } = await ran('open-unwritten');
    expect([runs, result.status]).toEqual([1, 'ok']);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'job.line', job: 'booking-recovery' }), expect.any(String));
  });

  it('a line that is never answered: one question at a time, and no end waits for it', async () => {
    server.door = 'open';
    server.queries.length = 0;
    server.line = () => new Promise(() => {});
    try {
      const lock = createPgLock({ connectionString: URL, log: quietLog(), beatMs: 5, tellMs: 40 });
      await lock.acquire([7, 6]);
      await lock.door('refund-check', [7, 6]);
      await new Promise((r) => { setTimeout(r, 60); });
      expect(await lock.release([7, 6])).toBe(true);
      const run = createPgLock({ connectionString: URL, log: quietLog(), beatMs: 5, tellMs: 40, untilExit: true });
      await run.acquire([7, 5]);
      await run.door('refund-check', [7, 5]);
      await run.release([7, 5]);
      await run.done();
      expect(server.queries.filter((q) => /switch_doors_worker/.test(q.sql))).toHaveLength(2);
      await lock.end();
    } finally { server.line = null; }
  });

  it('without migration 0087, and for listing-refresh, all is as before', async () => {
    expect((await ran(() => { throw Object.assign(new Error('no function'), { code: '42883' }); })).runs).toBe(1);
    const { runs, asked } = await ran('shut', { live: false });
    expect([runs, asked]).toEqual([1, []]);
    expect(require('../jobs/registry').JOBS.filter((j) => !j.live).map((j) => j.name)).toEqual(['listing-refresh']);
  });

  it('--run: 0 when it was held back, 1 when the door cannot be read', async () => {
    const { runOnce } = require('../worker');
    const once = async (door) => { server.door = door; const w = makeWorker(); return runOnce('booking-recovery', { jobs: [job(jest.fn())], lock: w.lock, runner: w.runner, log: w.log }); };
    expect(await once('shut')).toBe(0);
    expect(await once(() => { throw new Error('no answer'); })).toBe(1);
  });
});
