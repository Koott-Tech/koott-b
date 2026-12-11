/**
 * Story 6.1, requirement 4 (AD-8; held H7): koott-b tells koott-f to drop cached pages.
 *
 *   utils/revalidate.js  revalidateTags(tags): POST FRONTEND_REVALIDATE_URL with
 *                        x-revalidate-secret and { tags }, the body koott-f's
 *                        src/app/api/revalidate/route.js accepts; revalidateTags() with no
 *                        argument is the therapist listing's call (no body), as today.
 *                        A failed or unset webhook never throws; logs carry no URL or secret.
 *   Pages                POST /api/pages/:key/publish and /restore/:id call it with
 *                        ['pages']; so does PUT /api/site-config/:key (it writes the same
 *                        published keys). A refused publish calls nothing; a dead webhook
 *                        doesn't fail the publish.
 *
 * The real server.js app on the in-memory fake Supabase; koott-f's webhook is a mocked
 * fetch. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());

const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const HOOK = 'http://koott-f.test/api/revalidate';
const SECRET = 'test-revalidate-secret';
const realFetch = global.fetch;
const hookFetch = jest.fn();
global.fetch = (url, init) => (String(url) === HOOK ? hookFetch(url, init) : realFetch(url, init));

const app = loadServer(require, { FRONTEND_REVALIDATE_URL: HOOK, FRONTEND_REVALIDATE_SECRET: SECRET });
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => { global.fetch = realFetch; return close(srv); });

const logger = require('../utils/logger');
const { globalCache } = require('../utils/cache');
const { revalidateTags, TAGS } = require('../utils/revalidate');
const { tellFrontend } = require('../utils/listingChanged');

const MARKETING_ID = '0e2e0000-0000-4000-8000-0000000006b1';
const staff = (r) => r
  .set('Authorization', `Bearer ${journey.tokenFor(MARKETING_ID, 'marketing')}`)
  .set('Origin', 'http://localhost:3000')
  .set('X-Forwarded-For', `198.51.100.${(seq += 1) % 250}`);
let seq = 0;

const REV_ID = '0e2e0000-0000-4000-8000-0000000006c1';
beforeEach(() => {
  process.env.FRONTEND_REVALIDATE_URL = HOOK;
  process.env.FRONTEND_REVALIDATE_SECRET = SECRET;
  hookFetch.mockReset();
  hookFetch.mockResolvedValue({ ok: true, status: 200 });
  globalCache.clear();
  fake.reset({
    users: [{ id: MARKETING_ID, email: 'marketing-rv@e2e.test', role: 'marketing', is_active: true }],
    cms: [{ key: 'site_about', data: { title: 'Old' }, draft_data: { title: 'New' } }],
    page_revisions: [{ id: REV_ID, page_key: 'site_about', kind: 'publish', before: { title: 'Older' }, after: { title: 'Old' }, created_at: '2026-12-01T00:00:00Z' }],
  });
});

/** The webhook calls made so far: [{ url, headers, body }]. */
const calls = () => hookFetch.mock.calls.map(([url, init]) => ({
  url,
  headers: init.headers,
  body: init.body === undefined ? undefined : JSON.parse(init.body),
}));
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('revalidateTags', () => {
  it('knows the six tags koott-f knows (lib/api/tags)', () => {
    expect(TAGS).toEqual(['therapists', 'blog', 'events', 'careers', 'plans', 'pages']);
  });

  it('POSTs { tags } with the secret header, as koott-f accepts', async () => {
    expect(await revalidateTags(['pages'])).toEqual({ status: 200 });
    expect(hookFetch).toHaveBeenCalledTimes(1);
    const [url, init] = hookFetch.mock.calls[0];
    expect(url).toBe(HOOK);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'x-revalidate-secret': SECRET, 'content-type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ tags: ['pages'] });
    expect(init.signal).toBeDefined();
  });

  it('sends each tag once', async () => {
    await revalidateTags(['blog', 'blog', 'events']);
    expect(calls()[0].body).toEqual({ tags: ['blog', 'events'] });
  });

  it("the therapist listing's call is unchanged: no body, the secret header only", async () => {
    await tellFrontend();
    const [url, init] = hookFetch.mock.calls[0];
    expect(url).toBe(HOOK);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'x-revalidate-secret': SECRET });
    expect(init.body).toBeUndefined();
  });

  it('sends nothing for an unknown tag or an empty list (koott-f would refuse the whole call)', async () => {
    expect(await revalidateTags(['everything'])).toMatchObject({ skipped: true });
    expect(await revalidateTags([])).toMatchObject({ skipped: true });
    expect(hookFetch).not.toHaveBeenCalled();
  });

  it('is off when the URL or the secret is unset', async () => {
    delete process.env.FRONTEND_REVALIDATE_SECRET;
    expect(await revalidateTags(['pages'])).toEqual({ skipped: true, reason: 'unset' });
    process.env.FRONTEND_REVALIDATE_SECRET = SECRET;
    delete process.env.FRONTEND_REVALIDATE_URL;
    expect(await revalidateTags(['pages'])).toEqual({ skipped: true, reason: 'unset' });
    expect(hookFetch).not.toHaveBeenCalled();
  });

  it("clears koott-b's own public cache first, so koott-f's next read is fresh", async () => {
    globalCache.set('public:/api/site-config/site_about', { success: true }, 60000);
    await revalidateTags(['pages']);
    expect(globalCache.get('public:/api/site-config/site_about')).toBeFalsy();
  });

  it('never throws; a refusal or a dead webhook is logged with tags and status only', async () => {
    const cap = logger.capture();
    try {
      hookFetch.mockResolvedValueOnce({ ok: false, status: 401 });
      expect(await revalidateTags(['pages'])).toEqual({ status: 401 });
      hookFetch.mockRejectedValueOnce(new Error(`connect ECONNREFUSED ${HOOK}`));
      expect(await revalidateTags(['blog'])).toEqual({ error: 'unreachable' });
      const timeout = new Error('timed out'); timeout.name = 'TimeoutError';
      hookFetch.mockRejectedValueOnce(timeout);
      expect(await revalidateTags(['careers'])).toEqual({ error: 'timeout' });
    } finally {
      cap.restore();
    }
    const events = cap.lines.map((l) => [l.event, l.tags, l.status || l.reason]);
    expect(events).toEqual([
      ['revalidate.refused', ['pages'], 401],
      ['revalidate.failed', ['blog'], 'unreachable'],
      ['revalidate.failed', ['careers'], 'timeout'],
    ]);
    expect(cap.text()).not.toContain(SECRET);
    expect(cap.text()).not.toContain('koott-f.test');
  });
});

describe('the Pages editor clears `pages`', () => {
  it('publish → one call with { tags: ["pages"] }', async () => {
    const res = await staff(request(srv).post('/api/pages/site_about/publish')).send({});
    expect(res.status).toBe(200);
    await settle();
    expect(calls()).toEqual([{ url: HOOK, headers: { 'x-revalidate-secret': SECRET, 'content-type': 'application/json' }, body: { tags: ['pages'] } }]);
    expect(fake.rows('cms').find((r) => r.key === 'site_about').data).toEqual({ title: 'New' });
  });

  it('restore → one call with { tags: ["pages"] }', async () => {
    const res = await staff(request(srv).post(`/api/pages/site_about/restore/${REV_ID}`)).send({});
    expect(res.status).toBe(200);
    await settle();
    expect(calls().map((c) => c.body)).toEqual([{ tags: ['pages'] }]);
  });

  it('a site-config save (the footer and page keys) → one call with { tags: ["pages"] }', async () => {
    const res = await staff(request(srv).put('/api/site-config/site_footer')).send({ data: { columns: [] } });
    expect(res.status).toBe(200);
    await settle();
    expect(calls().map((c) => c.body)).toEqual([{ tags: ['pages'] }]);
  });

  it('a refused publish (nothing to publish) or restore (no such version) calls nothing', async () => {
    fake.reset({
      users: [{ id: MARKETING_ID, email: 'marketing-rv@e2e.test', role: 'marketing', is_active: true }],
      cms: [], page_revisions: [],
    });
    expect((await staff(request(srv).post('/api/pages/site_faq/publish')).send({})).status).toBe(400);
    expect((await staff(request(srv).post(`/api/pages/site_faq/restore/${REV_ID}`)).send({})).status).toBe(404);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
  });

  it('a dead webhook does not fail the publish', async () => {
    hookFetch.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const res = await staff(request(srv).post('/api/pages/site_about/publish')).send({});
    expect(res.status).toBe(200);
    await settle();
    expect(hookFetch).toHaveBeenCalledTimes(1);
  });

  it('an unset webhook does not fail the publish and calls nothing', async () => {
    delete process.env.FRONTEND_REVALIDATE_URL;
    const res = await staff(request(srv).post('/api/pages/site_about/publish')).send({});
    expect(res.status).toBe(200);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
  });
});
