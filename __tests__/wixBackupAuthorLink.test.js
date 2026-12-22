/**
 * Three posts are tied to Shuhaima Hanna Katti's author page by a person's decision (story 8.2,
 * 23 Dec 2026): their own pages name her without a link, and her live author page lists them. The
 * other posts with her name stay as their pages say. The committed backup is loaded into the
 * in-memory database with the loader's own rows and read through the real public routes.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/tokenRevocation', () => ({ isTokenRevoked: jest.fn(async () => false), isUserRevoked: jest.fn(async () => false) }));
const path = require('path');
const request = require('supertest');
const express = require('express');
const fake = require('./support/fakeSupabase.cjs');
const { plan, readBundle } = require('../scripts/wix-backup/load');

const AUTHOR = '78c4b254-3498-489b-b089-a1eca2e2f628';
const LINKED = ['mental-health-at-work', 'suicidal-ideation', 'women-s-day-truth'];
const NOT_LINKED = [
  'bringing-the-best-in-your-child', 'companionship-is-important', 'malayalee-theapist', 'needofsexeducationandimpactofnosexeducation',
  'not-a-joke-any-more-your-mind-matters', 'sexeducationinkerala',
];

const bundle = readBundle(path.join(__dirname, '..', 'data', 'wix-backup-2026-12-10'));
const slugs = (posts) => posts.map((p) => p.slug).sort();
const hers = bundle.posts.filter((p) => p.author.name === 'Shuhaima Hanna Katti');

test('the backup links the three and says a person decided it; the other six have no link', () => {
  expect(slugs(hers.filter((p) => p.author.slug === AUTHOR))).toEqual(LINKED);
  expect(slugs(hers.filter((p) => p.author.slug === null))).toEqual(NOT_LINKED);
  expect(slugs(bundle.posts.filter((p) => p.author_linked))).toEqual(LINKED);
  hers.filter((p) => p.author_linked).forEach((p) => {
    expect(p.author_linked).toEqual({ on: '2026-12-23', reason: expect.stringMatching(/^Linked by a person: /) });
  });
});

test('they are the posts her live page lists, and her own list in the backup', () => {
  const her = bundle.members.find((m) => m.slug === AUTHOR);
  expect(slugs(her.posts)).toEqual(LINKED);
  expect([...her.all_posts].sort()).toEqual(LINKED);
});

test('read again as their pages stand, each of the three is unchanged and has lost nothing', () => {
  const { withPersonsLink, sameContent, doubtsOf } = require('../scripts/wix-backup/refresh');
  hers.filter((p) => p.author_linked).forEach((saved) => {
    const { author_linked: _, ...rest } = saved;
    const fromPage = { ...rest, author: { name: saved.author.name, slug: null } };
    const taken = withPersonsLink(saved, fromPage);
    expect([sameContent(saved, taken), doubtsOf('post', saved, taken).fields]).toEqual([true, []]);
    expect(sameContent(saved, fromPage)).toBe(false);
  });
});

test('loaded, her author page has exactly the three', async () => {
  const rows = plan(bundle);
  const id = (r) => ({ id: r.slug, ...r });
  fake.reset({ blogs: rows.posts.map(id), blog_authors: rows.authors.map(id), blog_categories: rows.categories.map(id), blog_post_categories: [] });
  const app = express();
  app.use('/api/blogs', require('../routes/blogs'));

  const { body } = await request(app).get(`/api/blogs/authors/${AUTHOR}`).expect(200);
  expect(body.data.author).toMatchObject({ slug: AUTHOR, name: 'Shuhaima Hanna Katti', post_count: 3 });
  expect(slugs(body.data.posts)).toEqual(LINKED);
  const one = await request(app).get('/api/blogs/slug/sexeducationinkerala').expect(200);
  expect(one.body.data.blog || one.body.data).toMatchObject({ author_name: 'Shuhaima Hanna Katti', author_slug: null });
});
