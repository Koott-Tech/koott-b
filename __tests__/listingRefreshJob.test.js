/**
 * Story 1.2, requirement 2 (R2; AD-15, AD-19): the worker job that refreshes the therapist list
 * where the database has no pg_net. One call for all waiting rows; only the rows it read are
 * deleted; a failed call keeps them. The trigger itself is proved by deploy/local-aws/prove.js.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const fake = require('./support/fakeSupabase.cjs');
const { runListingRefresh, DELETE_CHUNK } = require('../jobs/listingRefreshJob');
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
