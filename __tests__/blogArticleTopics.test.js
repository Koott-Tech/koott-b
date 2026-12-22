/**
 * Story 6.4, requirements 2 and 3 (R6; Q22; migration 0050): the article's Verified by,
 * Editor's pick and Key points, and the five blog topics over the Wix categories.
 *
 *   GET  /api/blogs/slug/:slug           + verified_by (author shape | null), is_editors_pick, key_points
 *   GET  /api/blogs                      every card + is_editors_pick; ?editors_pick=true
 *   POST / PUT /api/blogs/admin…         save verified_by_slug / is_editors_pick / key_points
 *   GET  /api/blogs/topics               { topics: [{ slug, label, sort_order, post_count, categories }] }
 *   GET  /api/blogs/topics/:slug         { topic, posts } | 404
 *   GET  /api/blogs/categories           + topic_slug
 *   PUT  /api/blogs/admin/categories/:slug  (marketing) { topic_slug } → { category }
 *
 * The real server.js app on the in-memory fake Supabase; koott-f's revalidate webhook is a
 * mocked fetch. No network.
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

const MARKETING = '0e2e0000-0000-4000-8000-0000000064a1';
const HR = '0e2e0000-0000-4000-8000-0000000064a2';
let seq = 0;
const as = (userId, role, r) => r
  .set('Authorization', `Bearer ${journey.tokenFor(userId, role)}`)
  .set('Origin', 'http://localhost:3000')
  .set('X-Forwarded-For', `198.51.100.${(seq += 1) % 250}`);
const marketing = (r) => as(MARKETING, 'marketing', r);

const BLOG = { picked: '0e2e0000-0000-4000-8000-0000000064b1', plain: '0e2e0000-0000-4000-8000-0000000064b2', older: '0e2e0000-0000-4000-8000-0000000064b3', draft: '0e2e0000-0000-4000-8000-0000000064b4' };
const post = (o) => ({
  title: o.slug.toUpperCase(), excerpt: 'Ex', content: '<p>x</p>', author_name: 'Ann', author_slug: 'ann-1', status: 'published',
  tags: [], categories: [], read_time_minutes: 4, created_at: '2026-06-01T00:00:00Z', view_count: 0, ...o,
});

const seed = () => fake.reset({
  users: [
    { id: MARKETING, email: 'marketing-64@e2e.test', role: 'marketing', is_active: true },
    { id: HR, email: 'hr-64@e2e.test', role: 'hr', is_active: true },
  ],
  blog_authors: [
    { id: 'a1', slug: 'ann-1', name: 'Ann Maria Thomson', title: 'Content Writer', bio: null, avatar_url: '/api/images/a.webp', email: 'ann@koott.invalid' },
    { id: 'a2', slug: 'dr-rev', name: 'Dr. Reviewer', title: 'Clinical Psychologist', bio: 'Reviews posts', avatar_url: null, phone: '+910000000000' },
  ],
  blog_topics: [
    { id: 't3', slug: 'ocd', label: 'OCD', sort_order: 30 },
    { id: 't1', slug: 'anxiety-and-stress', label: 'Anxiety and stress', sort_order: 10 },
    { id: 't2', slug: 'depression-and-mood', label: 'Depression and mood', sort_order: 20 },
    { id: 't4', slug: 'relationships', label: 'Relationships', sort_order: 40 },
    { id: 't5', slug: 'self-checks', label: 'Self-checks', sort_order: 50 },
  ],
  blog_categories: [
    { id: 'c1', slug: 'stress-management', label: 'Stress Management', display_position: 5, topic_slug: 'anxiety-and-stress' },
    { id: 'c2', slug: 'burnout', label: 'Burnout', display_position: 2, topic_slug: 'anxiety-and-stress' },
    { id: 'c3', slug: 'ocd', label: 'OCD', display_position: 9, topic_slug: 'ocd' },
    { id: 'c4', slug: 'adhd', label: 'ADHD', display_position: 1, topic_slug: null },
  ],
  blogs: [
    post({ id: BLOG.picked, slug: 'picked', published_at: '2026-12-05T00:00:00Z', is_editors_pick: true, verified_by_slug: 'dr-rev', key_points: ['One', 'Two', 'Three'] }),
    post({ id: BLOG.plain, slug: 'plain', published_at: '2026-12-06T00:00:00Z', is_editors_pick: false, verified_by_slug: null, key_points: [] }),
    post({ id: BLOG.older, slug: 'older-pick', published_at: '2026-01-01T00:00:00Z', is_editors_pick: true, key_points: [] }),
    post({ id: BLOG.draft, slug: 'draft-pick', status: 'draft', published_at: null, is_editors_pick: true }),
  ],
  blog_post_categories: [
    { blog_id: BLOG.picked, category_id: 'c1', position: 0 },
    { blog_id: BLOG.picked, category_id: 'c2', position: 1 }, // counted once under its topic
    { blog_id: BLOG.plain, category_id: 'c2', position: 0 },
    { blog_id: BLOG.draft, category_id: 'c1', position: 0 }, // a draft: never counted or listed
    { blog_id: BLOG.older, category_id: 'c4', position: 0 },
  ],
});

beforeEach(() => {
  hookFetch.mockReset();
  hookFetch.mockResolvedValue({ ok: true, status: 200 });
  globalCache.clear();
  seed();
});

const settle = () => new Promise((r) => setTimeout(r, 30));
const sentTags = () => hookFetch.mock.calls.map(([, init]) => JSON.parse(init.body).tags);
const noContact = (body) => {
  const text = JSON.stringify(body);
  ['@koott.invalid', '+910000000000'].forEach((v) => expect(text).not.toContain(v));
};

describe('GET /api/blogs/slug/:slug (requirement 2)', () => {
  test('a post with a reviewer, the flag and three key points', async () => {
    const res = await request(srv).get('/api/blogs/slug/picked').expect(200);
    const d = res.body.data;
    expect(d.verified_by).toEqual({ slug: 'dr-rev', name: 'Dr. Reviewer', title: 'Clinical Psychologist', bio: 'Reviews posts', avatar_url: null, profile_path: '/members-area/dr-rev/profile' });
    expect(d.is_editors_pick).toBe(true);
    expect(d.key_points).toEqual(['One', 'Two', 'Three']);
    // every key it had stays
    expect(d).toMatchObject({ slug: 'picked', author: { slug: 'ann-1', name: 'Ann Maria Thomson' }, author_name: 'Ann' });
    noContact(res.body);
  });

  test('a post with none of them: verified_by null, false, []', async () => {
    const res = await request(srv).get('/api/blogs/slug/plain').expect(200);
    expect(res.body.data).toMatchObject({ verified_by: null, is_editors_pick: false, key_points: [] });
  });

  test('before 0050 (no such columns on the row): null, false, []', async () => {
    fake.reset({ blogs: [{ id: 'x', slug: 'old', title: 'Old', status: 'published', content: '<p/>' }] });
    const res = await request(srv).get('/api/blogs/slug/old').expect(200);
    expect(res.body.data).toMatchObject({ verified_by: null, is_editors_pick: false, key_points: [] });
  });

  test('a reviewer slug whose author is gone: verified_by null', async () => {
    fake.reset({ blog_authors: [], blogs: [post({ id: 'y', slug: 'gone', published_at: '2026-01-01T00:00:00Z', verified_by_slug: 'nobody' })] });
    const res = await request(srv).get('/api/blogs/slug/gone').expect(200);
    expect(res.body.data.verified_by).toBeNull();
  });
});

describe('GET /api/blogs (requirement 2)', () => {
  test('every card carries is_editors_pick (a boolean)', async () => {
    const res = await request(srv).get('/api/blogs').expect(200);
    const cards = res.body.data.blogs;
    expect(cards.map((b) => [b.slug, b.is_editors_pick])).toEqual(expect.arrayContaining([['picked', true], ['plain', false], ['older-pick', true]]));
    cards.forEach((b) => expect(typeof b.is_editors_pick).toBe('boolean'));
    expect(cards.map((b) => b.slug)).not.toContain('draft-pick');
    const sel = fake.log.find((l) => l.table === 'blogs' && l.op === 'select');
    expect(sel.select).toContain('is_editors_pick');
  });

  test('?editors_pick=true: only flagged published posts, newest first', async () => {
    const res = await request(srv).get('/api/blogs?editors_pick=true').expect(200);
    expect(res.body.data.blogs.map((b) => b.slug)).toEqual(['picked', 'older-pick']);
    expect(res.body.data.blogs.every((b) => b.is_editors_pick === true)).toBe(true);
  });

  test('?editors_pick=true from staff asking for status=all still lists published posts only', async () => {
    const res = await marketing(request(srv).get('/api/blogs/admin?editors_pick=true&status=all')).expect(200);
    expect(res.body.data.blogs.map((b) => b.slug)).toEqual(['picked', 'older-pick']);
  });

  test('before 0050: cards answer is_editors_pick false; the editors-pick list is empty', async () => {
    const missing = { code: '42703', message: 'column blogs.is_editors_pick does not exist' };
    // A database before 0050: the rows have no such column (the fake does not project columns).
    fake.reset({ blogs: [post({ id: 'o1', slug: 'old-one', published_at: '2026-01-01T00:00:00Z' }), post({ id: 'o2', slug: 'old-two', published_at: '2026-02-01T00:00:00Z' })] });
    fake.failNext('blogs', 'select', missing); // with 0062's column
    fake.failNext('blogs', 'select', missing); // without it
    fake.failNext('blogs', 'select', missing); // 0050's own first try
    const res = await request(srv).get('/api/blogs').expect(200);
    expect(res.body.data.blogs.length).toBe(2);
    res.body.data.blogs.forEach((b) => expect(b.is_editors_pick).toBe(false));
    const selects = fake.log.filter((l) => l.table === 'blogs' && l.op === 'select' && l.select !== '*');
    expect(selects[0].select).toContain('is_editors_pick');
    expect(selects.at(-1).select).not.toContain('is_editors_pick');
    globalCache.clear();
    for (let i = 0; i < 4; i += 1) fake.failNext('blogs', 'select', missing);
    const picks = await request(srv).get('/api/blogs?editors_pick=true').expect(200);
    expect(picks.body.data.blogs).toEqual([]);
  });
});

describe('wix_post_id, the live feed\'s guid (story 8.2, migration 0062)', () => {
  const ID = '6b1f8bc97d53e0f266e85571';
  const withId = () => fake.reset({
    users: [{ id: MARKETING, email: 'marketing-64@e2e.test', role: 'marketing', is_active: true }],
    blogs: [post({ id: BLOG.picked, slug: 'picked', wix_post_id: ID, is_editors_pick: true }), post({ id: BLOG.plain, slug: 'plain', wix_post_id: null })],
  });

  test.each(['', '?fields=full'])('GET /api/blogs%s and the single post send it, null for a post written here', async (query) => {
    withId();
    const { body } = await request(srv).get(`/api/blogs${query}`).expect(200);
    expect(Object.fromEntries(body.data.blogs.map((b) => [b.slug, b.wix_post_id]))).toEqual({ picked: ID, plain: null });
    expect((await request(srv).get('/api/blogs/slug/picked').expect(200)).body.data.wix_post_id).toBe(ID);
    expect((await request(srv).get('/api/blogs/slug/plain').expect(200)).body.data.wix_post_id).toBeNull();
    if (!query) expect(fake.log.find((l) => l.table === 'blogs' && l.op === 'select').select).toContain('wix_post_id');
  });

  test('before 0062: the cards leave the field out and keep is_editors_pick', async () => {
    fake.reset({ blogs: [post({ id: BLOG.picked, slug: 'picked', is_editors_pick: true })] });
    fake.failNext('blogs', 'select', { code: '42703', message: 'column blogs.wix_post_id does not exist' });
    const { body } = await request(srv).get('/api/blogs').expect(200);
    expect(body.data.blogs).toEqual([expect.objectContaining({ slug: 'picked', is_editors_pick: true })]);
    expect(body.data.blogs[0]).not.toHaveProperty('wix_post_id');
    const selects = fake.log.filter((l) => l.table === 'blogs' && l.op === 'select' && l.select !== '*').map((l) => l.select);
    expect([selects.length, selects[1]]).toEqual([2, expect.stringMatching(/is_editors_pick$/)]);
  });

  // null would tell the feed "written here", and every old post would go out as a new one.
  test('before 0062: the full list and the single post leave the field out', async () => {
    fake.reset({ blogs: [post({ id: BLOG.picked, slug: 'picked' })] });
    expect((await request(srv).get('/api/blogs?fields=full').expect(200)).body.data.blogs[0]).not.toHaveProperty('wix_post_id');
    expect((await request(srv).get('/api/blogs/slug/picked').expect(200)).body.data).not.toHaveProperty('wix_post_id');
  });

  test('staff can neither set nor change it, and an edit keeps it', async () => {
    withId();
    await marketing(request(srv).post('/api/blogs/admin')).send({ title: 'Mine', content: '<p>x</p>', wix_post_id: 'f'.repeat(24) }).expect(201);
    expect(fake.rows('blogs').find((b) => b.title === 'Mine')).not.toHaveProperty('wix_post_id');
    for (const wix_post_id of ['f'.repeat(24), null, '']) {
      await marketing(request(srv).put(`/api/blogs/admin/${BLOG.picked}`)).send({ title: 'Edited', slug: 'edited', status: 'published', wix_post_id }).expect(200);
      expect(fake.rows('blogs').find((b) => b.id === BLOG.picked)).toMatchObject({ slug: 'edited', wix_post_id: ID });
    }
  });
});

describe('POST / PUT /api/blogs/admin… save the article fields (requirement 2)', () => {
  test('create saves all three (key points trimmed) and clears `blog`', async () => {
    const res = await marketing(request(srv).post('/api/blogs/admin')).send({
      title: 'New post', content: '<p>Hi</p>', status: 'published', verified_by_slug: 'dr-rev', is_editors_pick: true, key_points: ['  First  ', 'Second'],
    });
    expect(res.status).toBe(201);
    const row = fake.rows('blogs').find((b) => b.slug === 'new-post');
    expect(row).toMatchObject({ verified_by_slug: 'dr-rev', is_editors_pick: true, key_points: ['First', 'Second'] });
    await settle();
    expect(sentTags()).toEqual([['blog']]);
  });

  test('create without them leaves the columns to their defaults (nothing sent)', async () => {
    const res = await marketing(request(srv).post('/api/blogs/admin')).send({ title: 'Bare post', content: '<p>Hi</p>' });
    expect(res.status).toBe(201);
    const row = fake.rows('blogs').find((b) => b.slug === 'bare-post');
    expect(row).not.toHaveProperty('verified_by_slug');
    expect(row).not.toHaveProperty('key_points');
  });

  test('update: empty verified_by_slug → null, the flag off, key points replaced', async () => {
    const res = await marketing(request(srv).put(`/api/blogs/admin/${BLOG.picked}`)).send({ verified_by_slug: '', is_editors_pick: false, key_points: ['Only one'] });
    expect(res.status).toBe(200);
    expect(fake.rows('blogs').find((b) => b.id === BLOG.picked)).toMatchObject({ verified_by_slug: null, is_editors_pick: false, key_points: ['Only one'] });
    await settle();
    expect(sentTags()).toEqual([['blog']]);
  });

  test('update: key_points null → []; "true" accepted for the flag', async () => {
    const res = await marketing(request(srv).put(`/api/blogs/admin/${BLOG.plain}`)).send({ key_points: null, is_editors_pick: 'true', verified_by_slug: 'ann-1' });
    expect(res.status).toBe(200);
    expect(fake.rows('blogs').find((b) => b.id === BLOG.plain)).toMatchObject({ key_points: [], is_editors_pick: true, verified_by_slug: 'ann-1' });
  });

  test.each([
    ['an unknown reviewer slug', { verified_by_slug: 'nobody' }],
    ['a non-boolean flag', { is_editors_pick: 'yes' }],
    ['nine key points', { key_points: Array.from({ length: 9 }, (_, i) => `Point ${i}`) }],
    ['a blank key point', { key_points: ['Fine', '   '] }],
    ['a key point over 200 characters', { key_points: ['x'.repeat(201)] }],
    ['a key point that is not a string', { key_points: [42] }],
    ['key points that are not a list', { key_points: 'One\nTwo' }],
  ])('400 for %s, on create and update; nothing written, nothing cleared', async (_, extra) => {
    const before = fake.rows('blogs');
    const c = await marketing(request(srv).post('/api/blogs/admin')).send({ title: 'Refused', content: '<p>x</p>', ...extra });
    expect(c.status).toBe(400);
    const u = await marketing(request(srv).put(`/api/blogs/admin/${BLOG.plain}`)).send(extra);
    expect(u.status).toBe(400);
    expect(fake.rows('blogs')).toEqual(before);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
  });

  test('exactly 8 key points of 200 characters each are accepted', async () => {
    const points = Array.from({ length: 8 }, (_, i) => `${i}`.padEnd(200, 'x'));
    const res = await marketing(request(srv).put(`/api/blogs/admin/${BLOG.plain}`)).send({ key_points: points });
    expect(res.status).toBe(200);
    expect(fake.rows('blogs').find((b) => b.id === BLOG.plain).key_points).toEqual(points);
  });

  test('HR (not marketing) cannot save a post', async () => {
    const res = await as(HR, 'hr', request(srv).put(`/api/blogs/admin/${BLOG.plain}`)).send({ is_editors_pick: true });
    expect(res.status).toBe(403);
  });
});

describe('GET /api/blogs/topics (requirement 3)', () => {
  test('five topics in Figma order, each with its published post count and category slugs', async () => {
    const res = await request(srv).get('/api/blogs/topics').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({
      topics: [
        { slug: 'anxiety-and-stress', label: 'Anxiety and stress', sort_order: 10, post_count: 2, categories: ['burnout', 'stress-management'] },
        { slug: 'depression-and-mood', label: 'Depression and mood', sort_order: 20, post_count: 0, categories: [] },
        { slug: 'ocd', label: 'OCD', sort_order: 30, post_count: 0, categories: ['ocd'] },
        { slug: 'relationships', label: 'Relationships', sort_order: 40, post_count: 0, categories: [] },
        { slug: 'self-checks', label: 'Self-checks', sort_order: 50, post_count: 0, categories: [] },
      ],
    });
  });

  test('before 0050 (no blog_topics): an empty list', async () => {
    fake.failNext('blog_topics', 'select', { code: '42P01', message: 'relation "public.blog_topics" does not exist' });
    const res = await request(srv).get('/api/blogs/topics').expect(200);
    expect(res.body.data).toEqual({ topics: [] });
  });
});

describe('GET /api/blogs/topics/:slug (requirement 3)', () => {
  test('the topic and its published posts (any of its categories), newest first, each once, card fields', async () => {
    const res = await request(srv).get('/api/blogs/topics/anxiety-and-stress').expect(200);
    expect(res.body.data.topic).toEqual({ slug: 'anxiety-and-stress', label: 'Anxiety and stress', sort_order: 10, post_count: 2, categories: ['burnout', 'stress-management'] });
    expect(res.body.data.posts.map((p) => p.slug)).toEqual(['plain', 'picked']);
    expect(Object.keys(res.body.data.posts[0]).sort()).toEqual([
      'author_name', 'author_slug', 'categories', 'excerpt', 'featured_image_url', 'id', 'is_editors_pick', 'modified_at', 'published_at',
      'read_time_minutes', 'seo_description', 'seo_title', 'slug', 'tags', 'title',
    ]);
    expect(res.body.data.posts.find((p) => p.slug === 'picked').is_editors_pick).toBe(true);
  });

  test('a topic with no categories: post_count 0, posts []', async () => {
    const res = await request(srv).get('/api/blogs/topics/relationships').expect(200);
    expect(res.body.data).toEqual({ topic: { slug: 'relationships', label: 'Relationships', sort_order: 40, post_count: 0, categories: [] }, posts: [] });
  });

  test('unknown topic: 404', async () => {
    const res = await request(srv).get('/api/blogs/topics/nope').expect(404);
    expect(res.body.success).toBe(false);
  });
});

describe('categories carry topic_slug; marketing sets it (requirement 3)', () => {
  test('GET /api/blogs/categories: each with topic_slug (null when none); the URL unchanged', async () => {
    const res = await request(srv).get('/api/blogs/categories').expect(200);
    const bySlug = Object.fromEntries(res.body.data.categories.map((c) => [c.slug, c]));
    expect(bySlug.burnout).toMatchObject({ topic_slug: 'anxiety-and-stress', path: '/blog/categories/burnout' });
    expect(bySlug.adhd).toMatchObject({ topic_slug: null, path: '/blog/categories/adhd' });
    await request(srv).get('/api/blogs/categories/adhd').expect(200);
  });

  test('PUT sets a topic, clears it with empty, and clears `blog` each time', async () => {
    const set = await marketing(request(srv).put('/api/blogs/admin/categories/adhd')).send({ topic_slug: 'self-checks' });
    expect(set.status).toBe(200);
    expect(set.body.data.category).toMatchObject({ slug: 'adhd', label: 'ADHD', topic_slug: 'self-checks', path: '/blog/categories/adhd' });
    expect(fake.rows('blog_categories').find((c) => c.slug === 'adhd').topic_slug).toBe('self-checks');
    const cleared = await marketing(request(srv).put('/api/blogs/admin/categories/burnout')).send({ topic_slug: '' });
    expect(cleared.status).toBe(200);
    expect(fake.rows('blog_categories').find((c) => c.slug === 'burnout').topic_slug).toBeNull();
    const nulled = await marketing(request(srv).put('/api/blogs/admin/categories/ocd')).send({ topic_slug: null });
    expect(nulled.status).toBe(200);
    await settle();
    expect(sentTags()).toEqual([['blog'], ['blog'], ['blog']]);
    // the topics read follows at once (the public cache was cleared)
    const topics = await request(srv).get('/api/blogs/topics').expect(200);
    expect(topics.body.data.topics.find((t) => t.slug === 'self-checks').categories).toEqual(['adhd']);
  });

  test('an unknown topic 400, an unknown category 404, no topic_slug 400; nothing changes', async () => {
    const before = fake.rows('blog_categories');
    expect((await marketing(request(srv).put('/api/blogs/admin/categories/adhd')).send({ topic_slug: 'grief' })).status).toBe(400);
    expect((await marketing(request(srv).put('/api/blogs/admin/categories/nope')).send({ topic_slug: 'ocd' })).status).toBe(404);
    expect((await marketing(request(srv).put('/api/blogs/admin/categories/adhd')).send({})).status).toBe(400);
    expect(fake.rows('blog_categories')).toEqual(before);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
  });

  test('signed out 401; HR 403', async () => {
    expect((await request(srv).put('/api/blogs/admin/categories/adhd').send({ topic_slug: 'ocd' })).status).toBe(401);
    expect((await as(HR, 'hr', request(srv).put('/api/blogs/admin/categories/adhd')).send({ topic_slug: 'ocd' })).status).toBe(403);
  });
});
