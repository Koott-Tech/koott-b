/**
 * Story 13.4b, requirements 5 and 6 (AD-19, AD-22).
 *   5  Live jobs (they write data or message people) are off unless LIVE_JOBS=on: off, the
 *      run is skipped with one log line and the handler never called; on, it runs, unless its
 *      own older switch (BOOKING_SWEEPER, AUTO_TASKS, ANALYTICS_OUTBOX_ENABLED, SHEET_WRITING) is off.
 *   6  `node worker.js --run <name>` runs that job once under its lock, with the same rule,
 *      and exits 0; a failing job exits 1; an unknown name exits 1 listing the known names.
 */
jest.setTimeout(30000);

const path = require('path');
const { spawnSync } = require('child_process');
const { JOBS, byName } = require('../jobs/registry');
const { createRunner, offReason } = require('../jobs/runner');
const worker = require('../worker');

const SWITCHES = ['LIVE_JOBS', 'BOOKING_SWEEPER', 'AUTO_TASKS', 'ANALYTICS_OUTBOX_ENABLED', 'SHEET_WRITING'];
let saved;
beforeEach(() => {
  saved = Object.fromEntries(SWITCHES.map((k) => [k, process.env[k]]));
  SWITCHES.forEach((k) => delete process.env[k]);
});
afterEach(() => {
  SWITCHES.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
});

const fakeLock = () => ({
  calls: [],
  async acquire(key) { this.calls.push(['acquire', key]); return true; },
  async release(key) { this.calls.push(['release', key]); return true; },
  end: jest.fn(async () => {}),
});
const quiet = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });
const withHandler = (name, handler) => ({ ...byName(name), handler });

describe('requirement 5: live jobs are off unless switched on', () => {
  it('LIVE_JOBS defaults to off', () => {
    expect(require('../config/env').LIVE_JOBS).toBe(false);
  });

  // All but listing-refresh (story 1.2): it messages no one and changes no business data.
  const LIVE = JOBS.filter((j) => j.name !== 'listing-refresh');

  it('unset: every live job is skipped with one log line; no handler, no lock, nothing written or sent', async () => {
    for (const j of LIVE) {
      const handler = jest.fn();
      const lock = fakeLock();
      const log = quiet();
      const res = await createRunner({ lock, log }).run({ ...j, handler });
      expect(res).toEqual({ status: 'skipped', reason: 'live-jobs-off' });
      expect(handler).not.toHaveBeenCalled();
      expect(lock.calls).toEqual([]);
      expect(log.info).toHaveBeenCalledTimes(1);
      expect(log.info.mock.calls[0][1]).toBe(`Job ${j.name} skipped: live jobs are off here (LIVE_JOBS)`);
    }
  });

  it('off: the same', async () => {
    process.env.LIVE_JOBS = 'off';
    expect(LIVE.map(offReason)).toEqual(LIVE.map(() => 'live-jobs-off'));
    expect(offReason(byName('listing-refresh'))).toBeNull();
  });

  it('on: every job runs (its older switches unset); therapist-sheets only with SHEET_WRITING=on', async () => {
    process.env.LIVE_JOBS = 'on';
    expect(JOBS.filter((j) => offReason(j)).map((j) => [j.name, offReason(j)])).toEqual([['therapist-sheets', 'switched-off']]);
    process.env.SHEET_WRITING = 'on';
    expect(JOBS.map(offReason)).toEqual(JOBS.map(() => null));
    const handler = jest.fn(async () => ({ success: true }));
    const lock = fakeLock();
    expect(await createRunner({ lock, log: quiet() }).run(withHandler('session-reminders', handler))).toMatchObject({ status: 'ok' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(lock.calls.map(([op]) => op)).toEqual(['acquire', 'release']);
  });

  it.each([
    ['BOOKING_SWEEPER', ['booking-sweeper']],
    ['AUTO_TASKS', ['auto-tasks', 'payouts-without-a-rate']],
    ['ANALYTICS_OUTBOX_ENABLED', ['analytics-outbox', 'analytics-purge']],
    ['SHEET_WRITING', ['therapist-sheets']],
  ])('on, with %s=off: its jobs are skipped, the rest run', async (name, jobs) => {
    process.env.LIVE_JOBS = 'on';
    process.env.SHEET_WRITING = 'on';
    process.env[name] = 'off';
    const off = JOBS.filter((j) => offReason(j) === 'switched-off').map((j) => j.name);
    expect(off).toEqual(jobs);
    expect(JOBS.filter((j) => offReason(j) === null)).toHaveLength(JOBS.length - jobs.length);
    const handler = jest.fn();
    const log = quiet();
    expect(await createRunner({ log }).run(withHandler(jobs[0], handler))).toEqual({ status: 'skipped', reason: 'switched-off' });
    expect(handler).not.toHaveBeenCalled();
    expect(log.info.mock.calls[0][1]).toBe(`Job ${jobs[0]} skipped: ${name} is off`);
  });

  it('on, with an older switch set on (or true, as deployed .env files have it): runs', () => {
    process.env.LIVE_JOBS = 'on';
    process.env.BOOKING_SWEEPER = 'true';
    expect(offReason(byName('booking-sweeper'))).toBeNull();
  });
});

describe('requirement 6: --run <name>', () => {
  it('reads the name from --run name and --run=name', () => {
    expect(worker.runArg(['--run', 'booking-recovery'])).toBe('booking-recovery');
    expect(worker.runArg(['--run=audit-logs-cleanup'])).toBe('audit-logs-cleanup');
    expect(worker.runArg(['--run'])).toBe('');
    expect(worker.runArg([])).toBeNull();
  });

  it('a known job runs once under its lock, and exits 0', async () => {
    process.env.LIVE_JOBS = 'on';
    const handler = jest.fn(async () => ({ success: true }));
    const lock = fakeLock();
    const jobs = [withHandler('audit-logs-cleanup', handler)];
    const code = await worker.runOnce('audit-logs-cleanup', { jobs, lock, runner: createRunner({ lock, log: quiet() }), log: quiet() });
    expect(code).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(lock.calls).toEqual([['acquire', byName('audit-logs-cleanup').lockKey], ['release', byName('audit-logs-cleanup').lockKey]]);
    expect(lock.end).toHaveBeenCalledTimes(1);
  });

  it('follows the live-jobs rule: off, it is skipped and exits 0', async () => {
    const handler = jest.fn();
    const lock = fakeLock();
    const code = await worker.runOnce('booking-recovery', { jobs: [withHandler('booking-recovery', handler)], lock, runner: createRunner({ lock, log: quiet() }) });
    expect(code).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it('a failing job exits 1 (a throw, or { success: false })', async () => {
    process.env.LIVE_JOBS = 'on';
    const lock = fakeLock();
    const run = (handler) => worker.runOnce('booking-recovery', { jobs: [withHandler('booking-recovery', handler)], lock, runner: createRunner({ lock, log: quiet() }) });
    expect(await run(() => { throw new Error('boom'); })).toBe(1);
    expect(await run(async () => ({ success: false, error: 'count failed' }))).toBe(1);
    expect(lock.calls.filter(([op]) => op === 'release')).toHaveLength(2);
  });

  it('a worker is at the job: it waits for that, and then runs', async () => {
    process.env.LIVE_JOBS = 'on';
    const handler = jest.fn(async () => ({ success: true }));
    const answers = [false, false, true];
    const lock = { ...fakeLock(), acquire: async () => answers.shift() };
    const go = (more) => worker.runOnce('booking-sweeper', { againMs: 1, jobs: [withHandler('booking-sweeper', handler)], lock, runner: createRunner({ lock, log: quiet() }), ...more });
    expect([await go(), handler.mock.calls.length]).toEqual([0, 1]);
    lock.acquire = async () => false; // that worker never lets go
    expect([await go({ limitMs: 20 }), handler.mock.calls.length]).toEqual([1, 1]);
  });

  it('the lock cannot be asked for: it has not run, and exits 1', async () => {
    process.env.LIVE_JOBS = 'on';
    const handler = jest.fn();
    const lock = { ...fakeLock(), acquire: async () => { throw new Error('no Postgres'); } };
    expect(await worker.runOnce('booking-sweeper', { jobs: [withHandler('booking-sweeper', handler)], lock, runner: createRunner({ lock, log: quiet() }) })).toBe(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it('an unknown name exits 1 and lists the known names', async () => {
    const log = quiet();
    expect(await worker.runOnce('no-such-job', { lock: null, log })).toBe(1);
    expect(log.error).toHaveBeenCalledTimes(1);
    const [fields, msg] = log.error.mock.calls[0];
    expect(fields.known).toEqual(JOBS.map((j) => j.name));
    JOBS.forEach((j) => expect(msg).toContain(j.name));
  });
});

describe('node worker.js --run, as its own process (no database: live jobs off)', () => {
  const ROOT = path.join(__dirname, '..');
  const run = (args, extra = {}) => spawnSync(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), 'worker.js', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      SUPABASE_URL: 'http://127.0.0.1:9',
      SUPABASE_ANON_KEY: 'test-placeholder',
      SUPABASE_SERVICE_ROLE_KEY: 'test-placeholder',
      JWT_SECRET: 'test-placeholder-not-a-secret',
      FRONTEND_URL: 'http://localhost:3000',
      ALLOWED_ORIGINS: 'http://localhost:3000',
      // A closed local port: never connected to, because live jobs are off.
      DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:9/postgres',
      LIVE_JOBS: 'off',
      ...extra,
    },
  });
  const lines = (out) => out.split('\n').filter(Boolean).map((l) => JSON.parse(l));

  it('a known job with live jobs off: one skip line, exit 0', () => {
    const r = run(['--run', 'booking-recovery']);
    expect(r.status).toBe(0);
    const out = lines(r.stdout);
    expect(out.map((l) => l.msg)).toEqual(['Job booking-recovery skipped: live jobs are off here (LIVE_JOBS)', 'Stopped: nothing left to do']);
  });

  it('an unknown name: exit 1, the known names listed', () => {
    const r = run(['--run', 'no-such-job']);
    expect(r.status).toBe(1);
    const [line] = lines(r.stdout);
    expect(line.known).toEqual(JOBS.map((j) => j.name));
  });

  it('no DATABASE_URL: the worker will not start', () => {
    const r = run(['--run', 'booking-recovery'], { DATABASE_URL: '' });
    expect(r.status).toBe(1);
    expect(lines(r.stdout)[0].msg).toMatch(/koott-b worker cannot start.*DATABASE_URL/);
  });
});
