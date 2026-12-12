/**
 * Public read API for the koott.in content backup (story 15.2, migration 0042):
 *   GET /api/blogs/categories, /categories/:slug, /authors, /authors/:slug   (new)
 *   GET /api/blogs/slug/:slug     now also { author, category_refs }        (additive)
 *   GET /api/event-pages/public/:slug  now also { title, starts_at, ends_at, event }  (additive)
 *   GET /api/careers/slug/:slug   a backed-up job (unchanged route)
 * Only published posts are listed; no email, phone or login field appears in any answer.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
// The real routers are mounted; their admin routes need auth, which starts an hourly timer.
jest.mock('../utils/tokenRevocation', () => ({ isTokenRevoked: jest.fn(async () => false), isUserRevoked: jest.fn(async () => false) }));
const request = require('supertest');
const express = require('express');
const fake = require('./support/fakeSupabase.cjs');
const { globalCache } = require('../utils/cache');

const app = express();
app.use('/api/blogs', require('../routes/blogs'));
app.use('/api/event-pages', require('../routes/eventPages'));
app.use('/api/careers', require('../routes/careers'));

const PRIVATE = ['email', 'phone', 'password_hash', 'user_id'];
const PRIVATE_VALUES = ['@koott.invalid', '+910000000000', 'secret-user'];
const noPrivate = (body) => {
  const text = JSON.stringify(body);
  PRIVATE_VALUES.forEach((v) => expect(text).not.toContain(v));
  const walk = (o) => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (o && typeof o === 'object') { PRIVATE.forEach((k) => expect(o).not.toHaveProperty(k)); Object.values(o).forEach(walk); }
  };
  walk(body);
};

const post = (over) => ({
  id: over.slug, title: over.slug.toUpperCase(), excerpt: 'Ex', content: '<p>x</p>', structured_content: [], featured_image_url: '/api/images/blog-images/wix-backup/c.webp',
  author_id: null, author_name: 'Ann Maria Thomson', author_slug: 'ann-1', status: 'published', tags: ['Grief'], categories: ['ADHD'],
  read_time_minutes: 4, seo_title: 'SEO', seo_description: 'Desc', view_count: 0, published_at: '2026-06-30T05:57:04.809Z', created_at: '2026-06-30T05:57:04.809Z',
  modified_at: null, source_url: `https://www.koott.in/post/${over.slug}`, ...over,
});

beforeEach(() => {
  globalCache.clear();
  fake.reset({
    blog_authors: [
      { id: 'a1', slug: 'ann-1', wix_member_id: 'w1', name: 'Ann Maria Thomson', title: 'Content Writer', bio: null, avatar_url: '/api/images/blog-images/wix-backup/a.webp', source_url: 'https://www.koott.in/members-area/ann-1/profile', email: 'ann@koott.invalid', phone: '+910000000000', user_id: 'secret-user' },
      { id: 'a2', slug: 'kattishs', name: 'kattishs', title: null, avatar_url: null },
    ],
    blog_categories: [
      { id: 'c1', slug: 'adhd', label: 'ADHD', description: null, display_position: 37, wix_id: 'w-c1' },
      { id: 'c2', slug: 'grief', label: 'Grief', description: 'About grief', display_position: 1, wix_id: 'w-c2' },
    ],
    blogs: [
      post({ slug: 'adult-adhd-test', published_at: '2026-12-05T11:30:02.559Z' }),
      post({ slug: 'types-of-adhd', published_at: '2026-11-01T00:00:00.000Z' }),
      post({ slug: 'draft-one', status: 'draft', published_at: '2026-12-09T00:00:00.000Z' }),
      post({ slug: 'no-author', author_slug: null, author_name: 'Shuhaima', published_at: '2025-01-01T00:00:00Z' }),
    ],
    blog_post_categories: [
      { blog_id: 'adult-adhd-test', category_id: 'c1', position: 0 },
      { blog_id: 'adult-adhd-test', category_id: 'c2', position: 1 },
      { blog_id: 'types-of-adhd', category_id: 'c1', position: 0 },
      { blog_id: 'draft-one', category_id: 'c1', position: 0 },
    ],
    event_pages: [{
      id: 'e1', slug: 'marital-conflict-workshop-april', title: 'Marital Conflict Workshop - April', is_published: true,
      starts_at: '2025-04-12T13:30:00.000Z', ends_at: '2025-04-12T14:30:00.000Z',
      content: { seo_title: 'Marital Conflict Workshop - April | Koott', seo_description: 'Learn', wix_event: { title: 'Marital Conflict Workshop - April', location: { name: 'Google Meet', online: true }, blocks: [] } },
    }],
    careers: [{ id: 'j1', slug: 'psychiatrist-—-part-time', title: 'Psychiatrist — Part-time', status: 'open', description: '## About the Role\n\nHi', location: 'Remote', employment_type: 'Part-time', seo_title: 'Psychiatrist — Part-time', seo_description: 'Hi', content: { wix_job: { labels: ['Remote', 'Part-time'], sections: [] } } }],
  });
});

describe('GET /api/blogs/categories', () => {
  test('every category in live order with its published post count', async () => {
    const res = await request(app).get('/api/blogs/categories').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.categories).toEqual([
      { slug: 'grief', label: 'Grief', description: 'About grief', display_position: 1, cover_image_url: null, seo_title: null, seo_description: null, path: '/blog/categories/grief', topic_slug: null, post_count: 1 },
      { slug: 'adhd', label: 'ADHD', description: null, display_position: 37, cover_image_url: null, seo_title: null, seo_description: null, path: '/blog/categories/adhd', topic_slug: null, post_count: 2 },
    ]);
    noPrivate(res.body);
  });
});

describe('GET /api/blogs/categories/:slug', () => {
  test('the category and its published posts, newest first', async () => {
    const res = await request(app).get('/api/blogs/categories/adhd').expect(200);
    expect(res.body.data.category).toMatchObject({ slug: 'adhd', label: 'ADHD', post_count: 2 });
    expect(res.body.data.posts.map((p) => p.slug)).toEqual(['adult-adhd-test', 'types-of-adhd']);
    expect(Object.keys(res.body.data.posts[0]).sort()).toEqual([
      'author_name', 'author_slug', 'categories', 'excerpt', 'featured_image_url', 'id', 'is_editors_pick', 'modified_at', 'published_at',
      'read_time_minutes', 'seo_description', 'seo_title', 'slug', 'tags', 'title',
    ]); // is_editors_pick and topic_slug: story 6.4, additive
    noPrivate(res.body);
  });

  test('unknown slug: 404', async () => {
    const res = await request(app).get('/api/blogs/categories/nope').expect(404);
    expect(res.body.success).toBe(false);
  });

  test('a category with no posts: empty list', async () => {
    fake.reset({ blog_categories: [{ id: 'c9', slug: 'empty', label: 'Empty' }], blog_post_categories: [], blogs: [] });
    const res = await request(app).get('/api/blogs/categories/empty').expect(200);
    expect(res.body.data).toMatchObject({ category: { slug: 'empty', post_count: 0 }, posts: [] });
  });
});

describe('GET /api/blogs/authors', () => {
  test('every author with a published post count; no contact fields', async () => {
    const res = await request(app).get('/api/blogs/authors').expect(200);
    expect(res.body.data.authors).toEqual([
      { slug: 'ann-1', name: 'Ann Maria Thomson', title: 'Content Writer', bio: null, avatar_url: '/api/images/blog-images/wix-backup/a.webp', profile_path: '/members-area/ann-1/profile', post_count: 2 },
      { slug: 'kattishs', name: 'kattishs', title: null, bio: null, avatar_url: null, profile_path: '/members-area/kattishs/profile', post_count: 0 },
    ]);
    noPrivate(res.body);
  });
});

describe('GET /api/blogs/authors/:slug', () => {
  test('the author (a members-area id) and their published posts', async () => {
    const res = await request(app).get('/api/blogs/authors/ann-1').expect(200);
    expect(res.body.data.author).toMatchObject({ slug: 'ann-1', name: 'Ann Maria Thomson', post_count: 2 });
    expect(res.body.data.posts.map((p) => p.slug)).toEqual(['adult-adhd-test', 'types-of-adhd']);
    noPrivate(res.body);
  });

  test('unknown slug: 404', async () => {
    await request(app).get('/api/blogs/authors/nobody').expect(404);
  });
});

describe('GET /api/blogs/slug/:slug (additive)', () => {
  test('adds the author and the categories as slugs, keeps every field it had', async () => {
    const res = await request(app).get('/api/blogs/slug/adult-adhd-test').expect(200);
    const d = res.body.data;
    expect(d).toMatchObject({ slug: 'adult-adhd-test', title: 'ADULT-ADHD-TEST', author_name: 'Ann Maria Thomson', categories: ['ADHD'], tags: ['Grief'], seo_title: 'SEO' });
    expect(d.author).toEqual({ slug: 'ann-1', name: 'Ann Maria Thomson', title: 'Content Writer', bio: null, avatar_url: '/api/images/blog-images/wix-backup/a.webp', profile_path: '/members-area/ann-1/profile' });
    expect(d.category_refs).toEqual([{ slug: 'adhd', label: 'ADHD', path: '/blog/categories/adhd' }, { slug: 'grief', label: 'Grief', path: '/blog/categories/grief' }]);
    noPrivate(res.body);
  });

  test('a post with no author profile: author null', async () => {
    const res = await request(app).get('/api/blogs/slug/no-author').expect(200);
    expect(res.body.data).toMatchObject({ author: null, category_refs: [], author_name: 'Shuhaima' });
  });

  test('before migration 0042 (no link table rows / tables): the post still answers', async () => {
    fake.failNext('blog_authors', 'select', { message: 'relation "blog_authors" does not exist' });
    const res = await request(app).get('/api/blogs/slug/adult-adhd-test').expect(200);
    expect(res.body.data.slug).toBe('adult-adhd-test');
  });

  test('a draft is not served', async () => {
    await request(app).get('/api/blogs/slug/draft-one').expect(404);
  });
});

describe('events and jobs', () => {
  test('GET /api/event-pages/public/:slug adds title, dates and the live event details', async () => {
    const res = await request(app).get('/api/event-pages/public/marital-conflict-workshop-april').expect(200);
    expect(res.body.data).toMatchObject({
      slug: 'marital-conflict-workshop-april', status: 'published', seo_title: 'Marital Conflict Workshop - April | Koott', seo_description: 'Learn',
      title: 'Marital Conflict Workshop - April', starts_at: '2025-04-12T13:30:00.000Z', ends_at: '2025-04-12T14:30:00.000Z',
      event: { location: { name: 'Google Meet', online: true } },
    });
  });

  test('GET /api/careers/slug/:slug opens a job by its live slug (percent-encoded or not)', async () => {
    const res = await request(app).get('/api/careers/slug/psychiatrist-%E2%80%94-part-time').expect(200);
    expect(res.body.data).toMatchObject({ title: 'Psychiatrist — Part-time', location: 'Remote', employment_type: 'Part-time', seo_description: 'Hi' });
  });
});
