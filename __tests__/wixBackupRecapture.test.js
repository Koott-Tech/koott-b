/**
 * 18 Dec design update, D0.3 (decision U3): scripts/wix-backup/recapture.js merges chosen
 * koott.in posts and author profiles into the backup bundle. The merge is pure and tested
 * here; no network. Also: the shipped page list names only post / member paths, and the
 * bundle holds every page on it.
 */
const fs = require('fs');
const path = require('path');
const {
  targetsFrom, mergeItems, withAllPosts, withCategoryPosts, imageRefs, mergeManifest,
} = require('../scripts/wix-backup/recapture');

describe('targetsFrom', () => {
  test('post and member paths only (full koott.in URLs too), each once', () => {
    const { targets, refused } = targetsFrom([
      '/post/a', 'https://www.koott.in/post/a', '/members-area/x1/profile', '/blog/categories/c', '/jobs/j', 'https://evil.example/post/b',
    ]);
    expect(targets).toEqual([{ url: '/post/a', kind: 'post' }, { url: '/members-area/x1/profile', kind: 'member' }]);
    expect(refused).toEqual(['/blog/categories/c', '/jobs/j', 'https://evil.example/post/b']);
  });
});

describe('merging', () => {
  test('mergeItems replaces by url, adds new, sorts by slug', () => {
    const out = mergeItems(
      [{ url: '/post/b', slug: 'b', v: 1 }, { url: '/post/c', slug: 'c', v: 1 }],
      [{ url: '/post/b', slug: 'b', v: 2 }, { url: '/post/a', slug: 'a', v: 2 }],
    );
    expect(out).toEqual([{ url: '/post/a', slug: 'a', v: 2 }, { url: '/post/b', slug: 'b', v: 2 }, { url: '/post/c', slug: 'c', v: 1 }]);
  });

  test('withAllPosts lists each member\'s posts, newest first', () => {
    const posts = [
      { slug: 'old', author: { slug: 'm1' }, published_at: '2026-01-01' },
      { slug: 'new', author: { slug: 'm1' }, published_at: '2026-12-17' },
      { slug: 'other', author: { slug: 'm2' }, published_at: '2026-06-01' },
    ];
    expect(withAllPosts([{ slug: 'm1', all_posts: [] }, { slug: 'm3', all_posts: ['x'] }], posts))
      .toEqual([{ slug: 'm1', all_posts: ['new', 'old'] }, { slug: 'm3', all_posts: [] }]);
  });

  test('withCategoryPosts adds a post to its categories once, keeping their order', () => {
    const cats = [{ slug: 'adhd', posts: ['p1'] }, { slug: 'ocd', posts: [] }, { slug: 'other', posts: ['p9'] }];
    const posts = [{ slug: 'p2', categories: [{ slug: 'adhd' }, { slug: 'ocd' }] }, { slug: 'p1', categories: [{ slug: 'adhd' }] }];
    const out = withCategoryPosts(cats, posts);
    expect(out).toEqual([{ slug: 'adhd', posts: ['p1', 'p2'] }, { slug: 'ocd', posts: ['p2'] }, { slug: 'other', posts: ['p9'] }]);
    expect(out[2]).toBe(cats[2]);
    expect(withCategoryPosts(out, posts)).toEqual(out);
  });

  test('imageRefs: a post\'s cover and body images, a member\'s avatar, with capture.js file names', () => {
    const src = 'https://static.wixstatic.com/media/abc~mv2.jpg/v1/fill/w_980,h_551/x.jpg';
    const post = { cover: { src, uri: 'abc~mv2.jpg' }, blocks: [{ type: 'image', src, uri: 'abc~mv2.jpg' }, { type: 'paragraph' }] };
    expect(imageRefs('post', post).map((r) => r.file)).toEqual(['abc-mv2-w980.jpg', 'abc-mv2-w980.jpg']);
    expect(imageRefs('member', { avatar: null })).toEqual([]);
  });

  test('mergeManifest joins used_by and sorts by file', () => {
    const out = mergeManifest(
      [{ file: 'b.jpg', bytes: 1, used_by: ['/post/x'] }],
      [{ file: 'b.jpg', bytes: 1, used_by: ['/post/y'] }, { file: 'a.jpg', bytes: 2, used_by: ['/post/y'] }],
    );
    expect(out).toEqual([{ file: 'a.jpg', bytes: 2, used_by: ['/post/y'] }, { file: 'b.jpg', bytes: 1, used_by: ['/post/x', '/post/y'] }]);
  });
});

describe('the shipped list and the bundle', () => {
  const list = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'wix-backup', 'recapture-urls.json'), 'utf8'));
  const dir = path.join(__dirname, '..', 'data', 'wix-backup-2026-12-10');
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));

  test('names only post / member paths', () => {
    expect(targetsFrom(list.urls).refused).toEqual([]);
    expect(targetsFrom(list.urls).targets).toHaveLength(list.urls.length);
  });

  test('every listed page is in the bundle, with its count right', () => {
    const posts = read('posts.json');
    const members = read('members.json');
    const urls = new Set([...posts.items, ...members.items].map((i) => i.url));
    list.urls.forEach((u) => expect(urls.has(u)).toBe(true));
    expect(posts.count).toBe(posts.items.length);
    expect(members.count).toBe(members.items.length);
  });
});
