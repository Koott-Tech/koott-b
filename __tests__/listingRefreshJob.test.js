/**
 * Story 1.2, requirement 2 (R2; AD-15, AD-19): the worker job that refreshes the therapist list
 * where the database has no pg_net. One call for all waiting rows; only the rows it read are
 * deleted; a failed call keeps them. The trigger itself is proved by deploy/local-aws/prove.js.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/observability', () => ({ ...jest.requireActual('../utils/observability'), captureException: jest.fn() }));
const fake = require('./support/fakeSupabase.cjs');
const { captureException } = require('../utils/observability');
const { runListingRefresh, DELETE_CHUNK, TIMEOUT_MS } = require('../jobs/listingRefreshJob');
const { createRunner, offReason } = require('../jobs/runner');
const { byName } = require('../jobs/registry');

const HOOK = { name: 'listing_changed', url: 'http://api.test/api/internal/listing-changed', secret: 'made-up-secret' };
const changes = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, table_name: 'psychologists', op: 'UPDATE' }));
const answer = (status) => ({ ok: status >= 200 && status < 300, status });

beforeEach(() => { global.fetch = jest.fn(async () => answer(202)); });
const realFetch = global.fetch;
afterAll(() => { global.fetch = realFetch; });

it('nothing waiting: no call, and no log line', async () => {
  fake.reset({ listing_changes: [], internal_webhooks: [HOOK] });
  expect(await runListingRefresh()).toEqual({ idle: true });
  expect(fetch).not.toHaveBeenCalled();
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  await createRunner({ log }).run({ ...byName('listing-refresh'), handler: async () => ({ idle: true }) });
  expect(log.info).not.toHaveBeenCalled();
});

it('makes one call for all waiting rows, with the secret, then deletes them', async () => {
  fake.reset({ listing_changes: changes(DELETE_CHUNK * 2 + 5), internal_webhooks: [HOOK] });
  expect(await runListingRefresh()).toEqual({ success: true, changes: DELETE_CHUNK * 2 + 5 });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(HOOK.url);
  expect(init).toMatchObject({ method: 'POST', redirect: 'manual', headers: { 'x-webhook-secret': HOOK.secret } });
  expect(fake.rows('listing_changes')).toEqual([]);
});

it('keeps a change saved while the call was out, even one with a lower id', async () => {
  fake.reset({ listing_changes: [{ id: 5 }, { id: 7 }], internal_webhooks: [HOOK] });
  fetch.mockImplementation(async () => {
    await require('../config/supabase').supabaseAdmin.from('listing_changes').insert([{ id: 6 }, { id: 8 }]);
    return answer(202);
  });
  await runListingRefresh();
  expect(fake.rows('listing_changes').map((r) => r.id).sort()).toEqual([6, 8]);
});

it.each([
  ['refused', async () => answer(401), 'status 401'],
  ['redirected', async () => answer(301), 'status 301'],
  ['unreachable', async () => { throw new Error(`connect ECONNREFUSED ${HOOK.url} ${HOOK.secret}`); }, 'unreachable'],
])('%s: keeps every row for the next run, and gives no address or secret away', async (_, reply, reason) => {
  fake.reset({ listing_changes: changes(3), internal_webhooks: [HOOK] });
  fetch.mockImplementation(reply);
  expect(await runListingRefresh()).toEqual({ success: false, reason });
  expect(fake.rows('listing_changes')).toHaveLength(3);
});

it('turned off after the rows were written: clears them without a call', async () => {
  fake.reset({ listing_changes: changes(2), internal_webhooks: [] });
  expect(await runListingRefresh()).toEqual({ success: true, changes: 2 });
  expect(fetch).not.toHaveBeenCalled();
  expect(fake.rows('listing_changes')).toEqual([]);
});

it('before migration 0059 there is no outbox: nothing to do; another database error is a failure', async () => {
  fake.reset({ internal_webhooks: [HOOK] });
  fake.failNext('listing_changes', 'select', { code: 'PGRST205', message: 'Could not find the table' });
  expect(await runListingRefresh()).toEqual({ idle: true });
  fake.failNext('listing_changes', 'select', { code: '57014', message: 'canceling statement due to statement timeout' });
  await expect(runListingRefresh()).rejects.toMatchObject({ code: '57014' });
});

it('runs with LIVE_JOBS off: it messages no one and changes no business data', () => {
  const before = process.env.LIVE_JOBS;
  process.env.LIVE_JOBS = 'off';
  expect(offReason(byName('listing-refresh'))).toBeNull();
  if (before === undefined) delete process.env.LIVE_JOBS; else process.env.LIVE_JOBS = before;
});

it('gives up on an address that never answers', async () => {
  fake.reset({ listing_changes: changes(1), internal_webhooks: [HOOK] });
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort());
  fetch.mockImplementation((url, { signal } = {}) => new Promise((resolve, reject) => {
    if (signal && signal.aborted) reject(signal.reason);
  }));
  const gaveUp = await Promise.race([runListingRefresh(), new Promise((r) => { setTimeout(() => r('still waiting'), 500); })]);
  expect(timeout).toHaveBeenCalledWith(TIMEOUT_MS);
  timeout.mockRestore();
  expect(gaveUp).toEqual({ success: false, reason: 'unreachable' });
  expect(TIMEOUT_MS).toBeLessThan(20000); // the next run
});

describe('rows that wait for more than a day', () => {
  const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
  const left = () => fake.rows('listing_changes').map((r) => r.id);
  beforeEach(() => fetch.mockImplementation(async () => answer(500)));

  it('go when a newer one is kept, though the call failed', async () => {
    fake.reset({ listing_changes: [{ id: 1, changed_at: ago(50) }, { id: 2, changed_at: ago(25) }, { id: 3, changed_at: ago(23) }, { id: 4, changed_at: ago(0) }], internal_webhooks: [HOOK] });
    expect(await runListingRefresh()).toEqual({ success: false, reason: 'status 500' });
    expect(left()).toEqual([3, 4]);
  });
  it('all of them old: the last stays, so the refresh is still owed', async () => {
    fake.reset({ listing_changes: [{ id: 1, changed_at: ago(50) }, { id: 2, changed_at: ago(40) }], internal_webhooks: [HOOK] });
    await runListingRefresh();
    expect(left()).toEqual([2]);
    await runListingRefresh();
    expect(left()).toEqual([2]);
  });
});

describe('a refresh that keeps failing', () => {
  const setup = () => {
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const lock = { acquire: jest.fn(async () => true), release: jest.fn(async () => true) };
    const runner = createRunner({ log, lock });
    const job = byName('listing-refresh');
    const times = async (n, handler) => { for (let i = 0; i < n; i += 1) await runner.run({ ...job, handler }); }; // eslint-disable-line no-await-in-loop
    return { log, lock, times, after: job.reportAfter };
  };
  const refused = async () => ({ success: false, reason: 'status 401' });
  beforeEach(() => captureException.mockClear());

  it('logs why each time, and is reported once after several in a row, not every 20 seconds', async () => {
    const { log, times, after } = setup();
    expect(after).toBeGreaterThan(2);
    await times(after - 1, refused);
    expect(captureException).not.toHaveBeenCalled();
    await times(after * 3, refused);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException.mock.calls[0]).toEqual([expect.objectContaining({ message: 'Job listing-refresh keeps failing: status 401' }), { job: 'listing-refresh', failures: after }]);
    expect(log.warn.mock.calls[2]).toEqual([expect.objectContaining({ reason: 'status 401', failures: 3 }), expect.stringMatching(/: status 401$/)]);
  });
  it('a run that worked starts the count again', async () => {
    const { times, after } = setup();
    await times(after - 1, refused);
    await times(1, async () => ({ idle: true }));
    await times(after - 1, refused);
    expect(captureException).not.toHaveBeenCalled();
    await times(1, refused);
    expect(captureException).toHaveBeenCalledTimes(1);
  });
  it('the same for a database that is away: thrown errors and a lock that cannot be taken', async () => {
    const { lock, times, after } = setup();
    const down = async () => { throw new Error('connect ECONNREFUSED'); };
    await times(after - 2, down);
    lock.acquire.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await times(after * 2, down);
    expect(captureException).toHaveBeenCalledTimes(1);
  });
  it('a job that runs seldom is still reported at its first error', async () => {
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const seldom = { name: 'seldom', lockKey: [1, 1], handler: async () => { throw new Error('x'); } };
    const runner = createRunner({ log });
    await runner.run(seldom);
    await runner.run(seldom);
    expect(captureException).toHaveBeenCalledTimes(2);
  });
});
