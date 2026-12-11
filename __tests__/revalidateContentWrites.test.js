/**
 * Stories 6.2 and 6.3, requirement 5 (AD-8): content writes clear koott-f's cache tag.
 *
 *   blog     POST / PUT / DELETE /api/blogs/admin        → revalidateTags(['blog'])
 *
 * Each through utils/revalidate.js (story 6.1). A refused write calls nothing; a dead
 * webhook never fails the write. The real server.js app on the in-memory fake Supabase;
 * koott-f's webhook is a mocked fetch. No network.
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
beforeAll(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  srv = await listen(app);
});
afterAll(() => { global.fetch = realFetch; jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');

const STAFF = {
  marketing: '0e2e0000-0000-4000-8000-0000000006d1',
  hr: '0e2e0000-0000-4000-8000-0000000006d2',
};
let seq = 0;
const as = (role, r) => r
  .set('Authorization', `Bearer ${journey.tokenFor(STAFF[role], role)}`)
  .set('Origin', 'http://localhost:3000')
  .set('X-Forwarded-For', `198.51.100.${(seq += 1) % 250}`);

const BLOG_ID = '0e2e0000-0000-4000-8000-0000000006e1';
const seed = (extra = {}) => fake.reset({
  users: [
    { id: STAFF.marketing, email: 'marketing-cw@e2e.test', role: 'marketing', is_active: true },
    { id: STAFF.hr, email: 'hr-cw@e2e.test', role: 'hr', is_active: true },
  ],
  blogs: [{ id: BLOG_ID, slug: 'a-post', title: 'A post', content: '<p>Text</p>', status: 'published', published_at: '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z' }],
  ...extra,
});

beforeEach(() => {
  process.env.FRONTEND_REVALIDATE_URL = HOOK;
  process.env.FRONTEND_REVALIDATE_SECRET = SECRET;
  hookFetch.mockReset();
  hookFetch.mockResolvedValue({ ok: true, status: 200 });
  globalCache.clear();
  seed();
});

const settle = () => new Promise((r) => setTimeout(r, 30));
/** The tags each webhook call asked for, and that each carried the secret. */
const sent = () => hookFetch.mock.calls.map(([url, init]) => {
  expect(url).toBe(HOOK);
  expect(init.headers['x-revalidate-secret']).toBe(SECRET);
  return JSON.parse(init.body).tags;
});

describe('blog writes clear `blog` (story 6.2)', () => {
  it('create → { tags: ["blog"] }', async () => {
    const res = await as('marketing', request(srv).post('/api/blogs/admin')).send({ title: 'New post', content: '<p>Hello</p>', status: 'draft' });
    expect(res.status).toBe(201);
    await settle();
    expect(sent()).toEqual([['blog']]);
  });

  it('update → { tags: ["blog"] }', async () => {
    const res = await as('marketing', request(srv).put(`/api/blogs/admin/${BLOG_ID}`)).send({ title: 'A post, edited', status: 'published' });
    expect(res.status).toBe(200);
    await settle();
    expect(sent()).toEqual([['blog']]);
  });

  it('delete → { tags: ["blog"] }', async () => {
    const res = await as('marketing', request(srv).delete(`/api/blogs/admin/${BLOG_ID}`));
    expect(res.status).toBe(200);
    await settle();
    expect(sent()).toEqual([['blog']]);
    expect(fake.rows('blogs')).toEqual([]);
  });

  it('a refused write (no title) calls nothing', async () => {
    const res = await as('marketing', request(srv).post('/api/blogs/admin')).send({ content: '<p>Hello</p>' });
    expect(res.status).toBe(400);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
  });

  it('a dead webhook does not fail the write', async () => {
    hookFetch.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const res = await as('marketing', request(srv).delete(`/api/blogs/admin/${BLOG_ID}`));
    expect(res.status).toBe(200);
    await settle();
    expect(hookFetch).toHaveBeenCalledTimes(1);
  });
});
