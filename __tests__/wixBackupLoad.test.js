/**
 * The Wix content backup loader (story 15.2, criterion 6): where it may write, and the rows it
 * builds from the bundle. No database: resolveTarget and plan are pure.
 */
const { resolveTarget, plan, PRODUCTION_REFS, DEMO } = require('../scripts/wix-backup/load');

const LOCAL_ENV = { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'local-key' };
const argv = (...a) => ['node', 'load.js', ...a];

describe('resolveTarget: production is never a target', () => {
  const [PROD, OLD_PROD] = PRODUCTION_REFS;

  test('the production refs are the current and the older project', () => {
    expect(PRODUCTION_REFS).toEqual(['radviiokxmrzwzwxxssd', 'iylutfwntoqcnqnjdnnp']);
  });

  test.each([
    ['--target <production ref>', argv('--target', PROD), LOCAL_ENV],
    ['--target production', argv('--target', 'production'), LOCAL_ENV],
    ['--ref <production ref> with --target demo', argv('--target', 'demo', '--ref', PROD), { ...LOCAL_ENV, PGPW: 'x', DEMO_SUPABASE_SERVICE_ROLE_KEY: 'k' }],
    ['SUPABASE_REF = production, --target demo', argv('--target', 'demo'), { ...LOCAL_ENV, SUPABASE_REF: PROD, PGPW: 'x', DEMO_SUPABASE_SERVICE_ROLE_KEY: 'k' }],
    ['SUPABASE_URL = production (local default)', argv(), { SUPABASE_URL: `https://${PROD}.supabase.co`, SUPABASE_SERVICE_ROLE_KEY: 'k' }],
    ['SUPABASE_URL = production, --target demo', argv('--target', 'demo'), { SUPABASE_URL: `https://${PROD}.supabase.co`, PGPW: 'x', DEMO_SUPABASE_SERVICE_ROLE_KEY: 'k' }],
    ['the older production project in NEXT_PUBLIC_SUPABASE_URL', argv(), { ...LOCAL_ENV, NEXT_PUBLIC_SUPABASE_URL: `https://${OLD_PROD}.supabase.co` }],
    ['a production database URL', argv(), { ...LOCAL_ENV, LOCAL_DATABASE_URL: `postgresql://postgres.${PROD}:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres` }],
    ['DATABASE_URL naming production', argv('--target', 'demo'), { PGPW: 'x', DEMO_SUPABASE_SERVICE_ROLE_KEY: 'k', DATABASE_URL: `postgresql://db.${PROD}.supabase.co/postgres` }],
  ])('refuses %s', (_, a, env) => {
    const t = resolveTarget(a, env);
    expect(t.ok).toBe(false);
    expect(t.reason).toMatch(/production/i);
  });
});

describe('resolveTarget: local by default, demo only when asked', () => {
  test('local: the .env Supabase on this machine and the local database', () => {
    const t = resolveTarget(argv(), LOCAL_ENV);
    expect(t).toMatchObject({ ok: true, kind: 'local', storageUrl: 'http://127.0.0.1:54321', db: { connectionString: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' } });
  });

  test('local refuses a Supabase URL that is not this machine (e.g. demo without --target demo)', () => {
    const t = resolveTarget(argv(), { SUPABASE_URL: `https://${DEMO.ref}.supabase.co`, SUPABASE_SERVICE_ROLE_KEY: 'k' });
    expect(t.ok).toBe(false);
    expect(t.reason).toMatch(/not 127\.0\.0\.1\/localhost/);
  });

  test('local refuses a database URL that is not this machine', () => {
    const t = resolveTarget(argv(), { ...LOCAL_ENV, LOCAL_DATABASE_URL: 'postgresql://u:p@db.example.com:5432/postgres' });
    expect(t.ok).toBe(false);
  });

  test('local needs the service role key', () => {
    expect(resolveTarget(argv(), { SUPABASE_URL: 'http://localhost:54321' }).ok).toBe(false);
  });

  test('demo: the koott-demo project only, through its pooler', () => {
    const t = resolveTarget(argv('--target', 'demo'), { PGPW: 'pw', DEMO_SUPABASE_SERVICE_ROLE_KEY: 'k' });
    expect(t).toMatchObject({
      ok: true, kind: 'demo', ref: 'pbbvlopspprdjmqsksrw', user: 'postgres.pbbvlopspprdjmqsksrw', port: 5432,
      storageUrl: 'https://pbbvlopspprdjmqsksrw.supabase.co',
    });
  });

  test('demo refuses another SUPABASE_REF, a missing password or a missing storage key', () => {
    expect(resolveTarget(argv('--target', 'demo'), { SUPABASE_REF: 'abcdefghijklmnopqrst', PGPW: 'pw', DEMO_SUPABASE_SERVICE_ROLE_KEY: 'k' }).ok).toBe(false);
    expect(resolveTarget(argv('--target', 'demo'), { DEMO_SUPABASE_SERVICE_ROLE_KEY: 'k' }).ok).toBe(false);
    expect(resolveTarget(argv('--target', 'demo'), { PGPW: 'pw' }).ok).toBe(false);
    expect(resolveTarget(argv('--target', 'demo', '--no-images'), { PGPW: 'pw' }).ok).toBe(true);
  });

  test('demo refuses a --ref that is not koott-demo', () => {
    expect(resolveTarget(argv('--target', 'demo', '--ref', 'abcdefghijklmnopqrst'), { PGPW: 'pw', DEMO_SUPABASE_SERVICE_ROLE_KEY: 'k' }).ok).toBe(false);
  });

  test('any other target is refused', () => {
    expect(resolveTarget(argv('--target', 'staging'), LOCAL_ENV).ok).toBe(false);
    expect(resolveTarget(argv('--target'), LOCAL_ENV).ok).toBe(false);
  });
});

describe('plan: rows from the bundle', () => {
  const img = (file, src) => ({ type: 'image', uri: 'm~mv2.webp', width: 1920, height: 1080, src, alt: 'A <b>', caption: '', file });
  const bundle = {
    members: [{ url: '/members-area/abc123/profile', slug: 'abc123', wix_member_id: 'abc', name: 'Ann', title: 'Writer', about: null, avatar: { uri: 'a.webp', src: 'https://static.wixstatic.com/a', file: 'a-w300.webp' } }],
    categories: [{ url: '/blog/categories/adhd', slug: 'adhd', label: 'ADHD', description: null, display_position: 3, wix_id: 'c1', seo: { title: 'ADHD', description: null } }],
    posts: [
      {
        url: '/post/one', slug: 'one', title: 'One', seo_title: 'One  |  SEO', seo_description: 'Line one\nline two', excerpt: 'Ex',
        author: { name: 'Ann', slug: 'abc123' }, categories: [{ slug: 'adhd', label: 'ADHD' }], tags: [{ slug: 't', label: 'Tag' }],
        published_at: '2026-06-30T05:57:04.809Z', modified_at: '2026-07-01T00:00:00.000Z', read_time_minutes: 4,
        cover: { uri: 'c.webp', src: 'https://static.wixstatic.com/c', file: 'c-w1280.webp' },
        blocks: [
          { type: 'paragraph', text: 'Hi', html: 'Hi' },
          img('m-w980.webp', 'https://static.wixstatic.com/media/m~mv2.webp/v1/fill/w_980,h_551,al_c,q_85/m~mv2.webp'),
          { type: 'list', ordered: false, items: [{ text: 'x', html: 'x', blocks: [img('n-w980.webp', 'https://static.wixstatic.com/n')] }] },
        ],
      },
      { url: '/post/two', slug: 'two', title: 'Two', author: { name: 'Gone', slug: 'no-profile' }, categories: [], tags: [], published_at: '2025-01-01T00:00:00Z', blocks: [], seo: {} },
    ],
    events: [{
      url: '/event-details/e', slug: 'e', title: 'E', description: 'D', start: '2025-04-12T13:30:00.000Z', end: '2025-04-12T14:30:00.000Z',
      location: { name: 'Google Meet', online: true }, image: { uri: 'e.png', src: 'https://static.wixstatic.com/e', file: 'e-w1080.png', width: 1080, height: 1080 },
      blocks: [], seo: { title: 'E | Koott', description: 'D' },
    }],
    jobs: [{
      url: '/jobs/a-%E2%80%94-b', slug: 'a-—-b', title: 'A — B', labels: ['Remote', 'Part-time'], location: 'Remote', job_type: 'Part-time',
      sections: [{ heading: 'About the Role', blocks: [{ type: 'paragraph', text: 'Hello', html: 'Hello' }, { type: 'list', ordered: true, items: [{ text: 'One', html: 'One' }] }] }],
      seo: { title: 'A — B', description: 'Hello' },
    }],
  };
  const rows = plan(bundle);

  test('images point at the local copy; the Wix URL is kept only as source_url', () => {
    const [p] = rows.posts;
    expect(p.featured_image_url).toBe('/api/images/blog-images/wix-backup/c-w1280.webp');
    expect(p.content_images).toEqual(['/api/images/blog-images/wix-backup/m-w980.webp', '/api/images/blog-images/wix-backup/n-w980.webp']);
    expect(p.structured_content[1]).toMatchObject({ src: '/api/images/blog-images/wix-backup/m-w980.webp', source_url: expect.stringContaining('static.wixstatic.com') });
    expect(p.content).toContain('<img src="/api/images/blog-images/wix-backup/m-w980.webp" alt="A &lt;b&gt;"');
    expect(p.content).not.toContain('wixstatic');
    expect(rows.authors[0].avatar_url).toBe('/api/images/blog-images/wix-backup/a-w300.webp');
    expect(rows.events[0].wix_event.image_url).toBe('/api/images/blog-images/wix-backup/e-w1080.png');
  });

  test('a picture of Wix\'s own library goes out of the post, the cover becomes empty, and nothing else changes', () => {
    const library = (n) => ({ ...img(`11062b_${n}-mv2-w980.jpg`, `https://static.wixstatic.com/media/11062b_${n}~mv2.jpg/v1/x.jpg`), uri: `11062b_${n}~mv2.jpg` });
    const [one, ...others] = bundle.posts;
    const item = { text: 'x', html: 'x', blocks: [library('1')] };
    const odd = { ...one, cover: library('2'), blocks: [library('3'), ...one.blocks, { type: 'list', ordered: false, items: [item] }] };
    const [p] = plan({ ...bundle, posts: [odd, ...others] }).posts;
    expect(JSON.stringify(p)).not.toContain('11062b');
    expect(p.featured_image_url).toBeNull();
    expect(p.structured_content).toEqual([...rows.posts[0].structured_content, { type: 'list', ordered: false, items: [{ ...item, blocks: [] }] }]);
    expect({ ...p, featured_image_url: 0, structured_content: 0, content: 0 }).toEqual({ ...rows.posts[0], featured_image_url: 0, structured_content: 0, content: 0 });
  });

  test('a post: published, live dates, labels, SEO text with whitespace collapsed', () => {
    const [p] = rows.posts;
    expect(p).toMatchObject({
      slug: 'one', status: 'published', author_name: 'Ann', author_slug: 'abc123', categories: ['ADHD'], tags: ['Tag'],
      published_at: '2026-06-30T05:57:04.809Z', created_at: '2026-06-30T05:57:04.809Z', seo_title: 'One | SEO', seo_description: 'Line one line two',
      source_url: 'https://www.koott.in/post/one', canonical_url: null,
    });
    expect(rows.links[0]).toEqual({ post: 'one', categories: ['adhd'] });
  });

  test('an author with no live profile page: author_name only', () => {
    expect(rows.posts[1]).toMatchObject({ author_name: 'Gone', author_slug: null });
  });

  test('a job: markdown-ish description, open, SEO from the page', () => {
    const [j] = rows.jobs;
    expect(j).toMatchObject({ slug: 'a-—-b', status: 'open', location: 'Remote', employment_type: 'Part-time', seo_title: 'A — B' });
    expect(j.description).toBe('## About the Role\n\nHello\n\n1. One');
  });

  test('an event: published, dates as columns', () => {
    expect(rows.events[0]).toMatchObject({ slug: 'e', is_published: true, starts_at: '2025-04-12T13:30:00.000Z', seo_title: 'E | Koott' });
  });

  test('authors and categories carry no contact data', () => {
    expect(Object.keys(rows.authors[0]).sort()).toEqual(['avatar_url', 'bio', 'name', 'slug', 'source_url', 'title', 'wix_member_id']);
    expect(rows.categories[0]).toMatchObject({ slug: 'adhd', label: 'ADHD', display_position: 3 });
  });
});

describe('a post\'s Wix id (migration 0062)', () => {
  test('is loaded from the backup; without one the column is left out, so none is emptied', () => {
    const { postRow } = require('../scripts/wix-backup/load');
    const p = { url: '/post/a', slug: 'a', title: 'A', blocks: [] };
    expect(postRow({ ...p, wix_post_id: '6b1f8bc97d53e0f266e85571' }, new Set()).wix_post_id).toBe('6b1f8bc97d53e0f266e85571');
    [p, { ...p, wix_post_id: null }].forEach((x) => expect(postRow(x, new Set())).not.toHaveProperty('wix_post_id'));
  });
});

describe('check-ids.js: does the API serve the live ids?', () => {
  const fs = require('fs'); const http = require('http'); const os = require('os'); const path = require('path');
  const { spawn } = require('child_process');
  const [A, B] = ['a'.repeat(24), 'b'.repeat(24)];
  const check = async (blogs, feed) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-ids-'));
    const asked = [];
    // Two pages of one post each, whatever limit is asked.
    const server = http.createServer((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      const n = Number(new URL(req.url, 'http://x').searchParams.get('page'));
      res.end(JSON.stringify({ data: { blogs: blogs.slice(n - 1, n), pagination: { totalPages: blogs.length } } }));
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ items: [{ slug: 'one', wix_post_id: A }, { slug: 'two', wix_post_id: B }] }));
    fs.writeFileSync(path.join(dir, 'feed.xml'), feed || `<rss><item><link>https://www.koott.in/post/one</link><guid isPermaLink="false">${A}</guid></item></rss>`);
    const child = spawn(process.execPath, ['scripts/wix-backup/check-ids.js', '--api', `http://127.0.0.1:${server.address().port}`, '--feed', path.join(dir, 'feed.xml'), '--dir', dir], { cwd: path.join(__dirname, '..') });
    let out = '';
    [child.stdout, child.stderr].forEach((s) => s.on('data', (c) => { out += c; }));
    const code = await new Promise((r) => { child.on('close', r); });
    server.closeAllConnections(); await new Promise((r) => { server.close(r); });
    fs.rmSync(dir, { recursive: true });
    return { code, out, asked };
  };

  test('0 when every post in the feed and the backup has its id; every page is read, with GET', async () => {
    const r = await check([{ slug: 'one', wix_post_id: A }, { slug: 'two', wix_post_id: B }]);
    expect([r.code, r.out]).toEqual([0, 'feed: 1 of 1 posts have the live id\nbackup: 2 of 2 posts have the live id\n']);
    expect(r.asked).toEqual([1, 2].map((n) => `GET /api/blogs?limit=200&page=${n}`));
  });

  test('1 naming a post with another id, with none, or not served; 2 for a feed that is not one', async () => {
    const r = await check([{ slug: 'one', wix_post_id: B }]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`/post/one: served with ${B}, live has ${A}`);
    expect(r.out).toContain(`/post/two: not served, live has ${B}`);
    expect((await check([{ slug: 'one', wix_post_id: null }])).out).toContain('/post/one: served with no id');
    expect((await check([], '<html></html>')).code).toBe(2);
  });
});

describe('upsert: column types', () => {
  const { upsert } = require('../scripts/wix-backup/load');
  const capture = () => {
    const calls = [];
    return { calls, query: async (sql, params) => { calls.push({ sql, params }); return { rows: [{ id: 'x', inserted: true }] }; } };
  };

  test('blogs.content is text (the HTML as is); the jsonb columns are JSON', async () => {
    const c = capture();
    await upsert(c, 'blogs', { slug: 's', content: '<p>Hi</p>', tags: ['A'], structured_content: [{ type: 'paragraph' }], published_at: '2026-01-01T00:00:00Z' });
    const { sql, params } = c.calls[0];
    expect(params).toEqual(['s', '<p>Hi</p>', '["A"]', '[{"type":"paragraph"}]', '2026-01-01T00:00:00Z']);
    expect(sql).toContain('$2,');
    expect(sql).toContain('$3::jsonb');
    expect(sql).toContain('$5::timestamptz');
    expect(sql).toMatch(/on conflict \(slug\) do update/);
    expect(sql).toMatch(/is distinct from/);
  });

  test('event_pages / careers content is jsonb', async () => {
    const c = capture();
    expect(await upsert(c, 'careers', { slug: 's', content: { a: 1 }, description: 'text' })).toBe('inserted');
    expect(c.calls[0].params).toEqual(['s', '{"a":1}', 'text']);
    expect(c.calls[0].sql).toContain('$2::jsonb');
  });
});
